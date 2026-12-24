const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

exports.handler = async (event) => {
  // Tarayıcı CORS ön kontrolü (preflight)
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: CORS_HEADERS,
      body: ''
    };
  }

  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: 'Method Not Allowed' })
    };
  }

  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return {
        statusCode: 500,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'GEMINI_API_KEY is not configured in Netlify' })
      };
    }

    const { images, model, zone, vin, parts } = JSON.parse(event.body || '{}');
    if (!Array.isArray(images) || images.length === 0) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'At least one photo is required' })
      };
    }

    const selectedImages = images.slice(0, 3);

    // VIN 10th character year detection for Tesla Model 3
    let vinHint = 'Not provided';
    if (vin && vin.trim().length >= 10) {
      const yearChar = vin.trim().toUpperCase()[9];
      const preHighland = { J: 2018, K: 2019, L: 2020, M: 2021, N: 2022, P: 2023 };
      const highland = { R: 2024, S: 2025, T: 2026 };
      if (highland[yearChar]) {
        vinHint = `${vin.trim().toUpperCase()} (Detected year: ${highland[yearChar]} -> LIKELY HIGHLAND 2023-2026)`;
      } else if (preHighland[yearChar]) {
        vinHint = `${vin.trim().toUpperCase()} (Detected year: ${preHighland[yearChar]} -> PRE-HIGHLAND 2018-2023)`;
      } else {
        vinHint = vin.trim().toUpperCase();
      }
    }

    const catalogText = (parts || []).map(p =>
      `ID:${p.id} | Model:${p.model} | EN:${p.name_en} | KA:${p.name_ka} | OEM:${p.oem || '-'} | Price:${p.price} GEL`
    ).join('\n');

    const prompt = `You are an expert auto body & parts damage estimator for IJ AutoParts in Tbilisi.
Analyze the ${selectedImages.length} uploaded accident photo(s).
User selected model: ${model}
Impact area hint: ${zone}
VIN hint: ${vinHint}

TESLA MODEL 3 GENERATION DETECTION (CRITICAL):
- Distinguish clearly between:
  1) "Tesla Model 3 (2018-2023)" — classic wider/rounded headlights, fog lights/vents on lower bumper, older rear taillights.
  2) "Tesla Model 3 Highland (2023-2026)" — sleek/narrow aggressive headlights, clean bumper with NO fog lights, C-shaped integrated trunk taillights.
- Use BOTH the VIN hint (if provided) and visual cues in the photos.
- Only select parts from the catalog that match the detected generation (avoid mixing Highland parts with 2018-2023 parts).

HIDDEN DAMAGE RULES:
- If the front/rear bumper is heavily crushed, pushed in, or torn, ALSO include likely hidden internal parts from the catalog if available:
  - Reinforcement beam / balka (ბალკა)
  - Bumper cover / lower valance / alt koruma (ბამპერის ქვედა საფარი / კოვერი)
  - Radiator support / ekran (ეკრანი / რადიატორის პანელი)
  - Brackets, mounts, parking sensors, absorber foam
- If a headlight or fender is cracked/shifted, check if fender liner (პადკრილნიკი) or brackets are likely broken.

Available in-stock catalog:
${catalogText}

Return STRICT JSON only (no markdown fences) in this format:
{
  "detected_model": "Tesla Model 3 (2018-2023)" or "Tesla Model 3 Highland (2023-2026)" or "${model}",
  "selected_ids": [123, 456],
  "note_ka": "მოკლე ქართული განმარტება (აღნიშნე მოდელი და რატომ შეირჩა ეს ნაწილები, მაგ: ბამპერი ძლიერ არის დაზიანებული, ამიტომ ბალკა და ეკრანიც საჭიროა).",
  "note_en": "Short English explanation including detected generation and visible/hidden damage."
}`;

    const contentParts = [{ text: prompt }];
    for (const img of selectedImages) {
      const cleanBase64 = (img.base64 || '').replace(/^data:image\/\w+;base64,/, '');
      contentParts.push({
        inline_data: {
          mime_type: img.mimeType || 'image/jpeg',
          data: cleanBase64
        }
      });
    }

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: contentParts }],
          generationConfig: {
            temperature: 0.2,
            response_mime_type: 'application/json'
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok || data.error) {
      return {
        statusCode: 500,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          error: data?.error?.message || `Gemini API error (${response.status})`,
          details: data
        })
      };
    }

    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!rawText) {
      return {
        statusCode: 500,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'Gemini returned empty response', details: data })
      };
    }

    let parsed = {};
    try {
      const cleaned = rawText.replace(/```json|```/g, '').trim();
      parsed = JSON.parse(cleaned);
    } catch {
      parsed = {
        detected_model: model,
        selected_ids: [],
        note_ka: 'ანალიზი ვერ დასრულდა.',
        note_en: 'Could not parse AI response.',
        raw: rawText
      };
    }

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify(parsed)
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: err.message || 'Server error' })
    };
  }
};
