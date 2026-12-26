const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

const ALLOWED_MODELS = [
  'Ford Fusion',
  'Tesla Model 3 (2018-2023)',
  'Tesla Model 3 Highland (2023-2026)',
  'Tesla Model Y',
  'Ford Mustang Mach-E'
];

const STRUCTURAL_KEYWORDS = [
  'balka', 'ბალკა', 'reinforcement', 'beam',
  'ekran', 'ეკრანი', 'support', 'core', 'radiator',
  'absorber', 'აბსორბერ'
];

const ALLOWED_ZONES = ['front', 'rear', 'side', 'trunk', 'door', 'fender', 'rocker', 'unknown'];

function isStructuralPart(part) {
  const hay = `${part.name_en || ''} ${part.name_ka || ''} ${part.oem || ''}`.toLowerCase();
  return STRUCTURAL_KEYWORDS.some(k => hay.includes(k));
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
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
    const requestedModel = ALLOWED_MODELS.includes(model) ? model : '';

    // VIN 10th character year detection for Tesla Model 3
    let vinHint = 'Not provided';
    if (vin && vin.trim().length >= 10) {
      const yearChar = vin.trim().toUpperCase()[9];
      const preHighland = { J: 2018, K: 2019, L: 2020, M: 2021, N: 2022, P: 2023 };
      const highland = { R: 2024, S: 2025, T: 2026 };
      if (highland[yearChar]) {
        vinHint = `${vin.trim().toUpperCase()} (Year ${highland[yearChar]} -> HIGHLAND 2023-2026)`;
      } else if (preHighland[yearChar]) {
        vinHint = `${vin.trim().toUpperCase()} (Year ${preHighland[yearChar]} -> PRE-HIGHLAND 2018-2023)`;
      } else {
        vinHint = vin.trim().toUpperCase();
      }
    }

    const partsList = Array.isArray(parts) ? parts.slice(0, 220) : [];
    const partById = new Map(partsList.map(p => [String(p.id), p]));

    const catalogText = partsList.map(p =>
      `ID:${p.id} | Model:${p.model} | EN:${p.name_en || ''} | KA:${p.name_ka || ''} | OEM:${p.oem || '-'} | Price:${p.price || 0} GEL`
    ).join('\n');

    const prompt = `You are an expert automotive damage & parts estimator for IJ AutoParts in Tbilisi.
Analyze ${selectedImages.length} uploaded accident photo(s).
User selected model: ${requestedModel || 'NONE (auto-detect strictly from photo/VIN)'}
Impact area hint (optional): ${zone || 'auto'}
VIN hint: ${vinHint}

STEP 1 — DETECT MODEL & GENERATION:
- Allowed models: ${ALLOWED_MODELS.join(', ')}.
- If user selected NONE, detect the car strictly from photos and VIN. NEVER default to Ford Fusion when unsure.
- Distinguish Tesla Model 3 (2018-2023) vs Tesla Model 3 Highland (2023-2026) using VIN + visual cues (headlights, bumper, fog lights). Pre-Highland has vertical fog light vents and rounder headlights. Highland has slim sharp headlights and no fog lights.
- Distinguish Tesla Model 3 vs Tesla Model Y (Model Y is a taller crossover SUV with black wheel arch trim).
- NEVER mix generations or models.

STEP 2 — MULTI-ZONE & SEVERITY ANALYSIS:
- Detect ALL visibly damaged areas in "zones" (e.g. ["front", "fender"], ["rear", "trunk", "door"]).
- Classify "severity":
  - "minor": light scratch, scuff, minor corner rub, intact panels/mounts.
    -> NEVER include structural/internal parts (reinforcement beam/balka, radiator support/ekran, absorber, core support). Max 2 IDs.
  - "moderate": dent, crack, torn bumper cover, broken lamp/mirror, panel alignment issue without major frame crush.
    -> Prefer outer body/lighting/trim parts matching the visible zones. Structural parts allowed ONLY if clearly exposed/bent. Max 6 IDs.
  - "severe": heavy crush, collapsed front/rear, detached panels, shifted radiator/frame.
    -> Include body/panel parts across ALL damaged zones PLUS structural/internal parts (balka/reinforcement, ekran/support, absorber). Max 10 IDs.

STEP 3 — MATCH IN-STOCK CATALOG IDS ("selected_ids"):
- ONLY select IDs from the Catalog below that STRICTLY match the detected model and the visible damaged parts.
- NO duplicate IDs, NO unrelated parts.

STEP 4 — LIST MISSING / OUT-OF-STOCK PARTS ("missing_parts"):
- List EVERY other part that IS genuinely needed to repair the visible damage (including likely hidden parts on moderate/severe hits like bumper brackets, parking sensors, wiring, radiator/condenser, reinforcement beam, or airbag if deployed/likely) that is NOT found in the matching catalog IDs above.
- Provide BOTH Georgian name ("name_ka", e.g., "აირბაგი (საჭის / მუხლის)", "წინა ბამპერის ბალკა", "პარკირების სენსორები") and English name ("name_en").
- Do NOT repeat parts already included in "selected_ids".

Catalog:
${catalogText}

Return STRICT JSON only (no markdown fences):
{
  "detected_model": "exact allowed model name or empty string",
  "zones": ["front"],
  "severity": "minor|moderate|severe",
  "selected_ids": [123],
  "missing_parts": [
    {
      "name_ka": "ქართული დასახელება",
      "name_en": "English part name"
    }
  ],
  "note_ka": "მოკლე ქართული განმარტება (მოდელი, დაზიანებული ზონები, სიმძიმე და მიზეზი).",
  "note_en": "Short English explanation of model, visible zones, severity, and needed parts."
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
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: contentParts }],
          generationConfig: {
            temperature: 0.1,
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
        detected_model: requestedModel,
        zones: ['unknown'],
        severity: 'moderate',
        selected_ids: [],
        missing_parts: [],
        note_ka: 'წინასწარი ანალიზი ვერ დასრულდა; ნაწილები აირჩიეთ სიიდან.',
        note_en: 'Could not parse AI response; select parts manually.'
      };
    }

    const detectedModel = ALLOWED_MODELS.includes(parsed.detected_model)
      ? parsed.detected_model
      : requestedModel;

    const severity = ['minor', 'moderate', 'severe'].includes(parsed.severity)
      ? parsed.severity
      : 'moderate';

    const zonesOut = Array.isArray(parsed.zones)
      ? [...new Set(parsed.zones.map(z => String(z || '').toLowerCase().trim()).filter(z => ALLOWED_ZONES.includes(z)))]
      : [];
    if (!zonesOut.length) zonesOut.push('unknown');

    const maxIds = severity === 'minor' ? 2 : severity === 'moderate' ? 6 : 10;
    const cleanIds = [];
    const seen = new Set();

    for (const id of (Array.isArray(parsed.selected_ids) ? parsed.selected_ids : [])) {
      const key = String(id);
      if (seen.has(key)) continue;
      const part = partById.get(key);
      if (!part) continue;
      if (detectedModel && part.model !== detectedModel) continue;
      if (severity === 'minor' && isStructuralPart(part)) continue;

      seen.add(key);
      cleanIds.push(part.id);
      if (cleanIds.length >= maxIds) break;
    }

    const missingParts = Array.isArray(parsed.missing_parts)
      ? parsed.missing_parts
          .filter(m => m && (m.name_ka || m.name_en))
          .map(m => ({
            name_ka: String(m.name_ka || m.name_en || '').trim(),
            name_en: String(m.name_en || m.name_ka || '').trim()
          }))
          .slice(0, 12)
      : [];

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        detected_model: detectedModel,
        zones: zonesOut,
        severity,
        selected_ids: cleanIds,
        missing_parts: missingParts,
        note_ka: parsed.note_ka || 'წინასწარი შეფასება.',
        note_en: parsed.note_en || 'Preliminary estimate.'
      })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: err.message || 'Server error' })
    };
  }
};
