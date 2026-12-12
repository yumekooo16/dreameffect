import {
  CONTRACT_FIELD_DEFS,
  normalizeFieldValue,
  type ContractFieldName,
  type ExtractedFieldRecord,
  type FieldConfidence,
} from "@/src/lib/contracts/fields";

export type OcrDocumentInput = {
  type: string;
  mimeType: string;
  bytes: Uint8Array;
  filename?: string;
};

export type OcrExtractionResult = {
  fields: Array<{
    field_name: ContractFieldName;
    value: string | null;
    confidence: FieldConfidence;
    source_document: string;
  }>;
  rawNotes?: string | null;
  provider: "openai" | "none";
};

const OPENAI_RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const OPENAI_MAX_ATTEMPTS = 4;
const OPENAI_BASE_DELAY_MS = 1_000;

function isOpenAiConfigured() {
  return Boolean(process.env.OPENAI_API_KEY?.trim());
}

function bytesToDataUrl(bytes: Uint8Array, mimeType: string) {
  const base64 = Buffer.from(bytes).toString("base64");
  return `data:${mimeType};base64,${base64}`;
}

function asNullableString(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asConfidence(value: unknown): FieldConfidence {
  if (value === "high" || value === "medium" || value === "low") return value;
  return "unknown";
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const asSeconds = Number(header);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.min(asSeconds * 1_000, 30_000);
  }
  const asDate = Date.parse(header);
  if (Number.isFinite(asDate)) {
    return Math.min(Math.max(asDate - Date.now(), 0), 30_000);
  }
  return null;
}

function backoffDelayMs(attempt: number, retryAfterHeader: string | null) {
  const fromHeader = parseRetryAfterMs(retryAfterHeader);
  if (fromHeader != null) return fromHeader;
  const exponential = OPENAI_BASE_DELAY_MS * 2 ** (attempt - 1);
  const jitter = Math.floor(Math.random() * 250);
  return Math.min(exponential + jitter, 12_000);
}

function openaiFailureMessage(status: number, body: string): string {
  const lower = body.toLowerCase();
  if (status === 401 || status === 403) {
    return "Clé OPENAI_API_KEY invalide ou non autorisée. Corrigez la clé puis réessayez.";
  }
  if (status === 429) {
    if (lower.includes("insufficient_quota") || lower.includes("billing")) {
      return "Quota OpenAI épuisé (facturation / crédits). Vérifiez le compte OpenAI ou saisissez les champs manuellement.";
    }
    return "Limite de débit OpenAI atteinte (429). Réessayez dans un instant ou saisissez les champs manuellement.";
  }
  if (status >= 500) {
    return `Service OpenAI indisponible (${status}). Réessayez plus tard ou saisissez manuellement.`;
  }
  return `Extraction OCR impossible (${status}). Vérifiez OPENAI_API_KEY / quotas.`;
}

/**
 * Extrait UNIQUEMENT les infos visibles sur les documents.
 * Absente / illisible → null (jamais inventée).
 * En cas de quota / rate-limit OpenAI : repli soft (champs vides) pour saisie manuelle.
 */
export async function extractContractFieldsFromDocuments(
  documents: OcrDocumentInput[]
): Promise<OcrExtractionResult> {
  if (!isOpenAiConfigured()) {
    return {
      fields: [],
      rawNotes:
        "OPENAI_API_KEY manquante : extraction automatique désactivée. Saisie manuelle requise.",
      provider: "none",
    };
  }

  if (documents.length === 0) {
    return {
      fields: [],
      rawNotes: "Aucun document à analyser.",
      provider: "openai",
    };
  }

  const fieldNames = CONTRACT_FIELD_DEFS.map((item) => item.name);

  const systemPrompt = [
    "Tu es un extracteur OCR pour un dossier de location automobile en France.",
    "Tu lis UNIQUEMENT les informations présentes et lisibles sur les documents fournis.",
    "Tu ne rédiges jamais de contrat, tu ne reformules jamais de clause, tu n'inventes jamais une valeur.",
    "Si une information est absente, floue, coupée ou illisible : renvoie null.",
    "Ne complète jamais une adresse ou un nom par déduction.",
    "Réponds uniquement en JSON valide, sans markdown.",
    "Format :",
    JSON.stringify({
      fields: [
        {
          field_name: "first_name",
          value: "string|null",
          confidence: "high|medium|low",
          source_document:
            "id_card|id_card_back|driving_license|proof_of_address",
        },
      ],
      notes: "string|null",
    }),
    `Champs autorisés uniquement : ${fieldNames.join(", ")}.`,
  ].join("\n");

  const content: Array<Record<string, unknown>> = [
    {
      type: "text",
      text:
        "Extrais les champs du locataire à partir de ces documents. " +
        "Chaque champ doit indiquer le document source. Null si non lisible.",
    },
  ];

  for (const doc of documents) {
    const isImage = doc.mimeType.startsWith("image/");
    content.push({
      type: "text",
      text: `Document type=${doc.type} mime=${doc.mimeType} file=${doc.filename ?? "unknown"}`,
    });

    if (isImage) {
      content.push({
        type: "image_url",
        image_url: {
          url: bytesToDataUrl(doc.bytes, doc.mimeType),
          // "auto" consomme nettement moins de tokens/quota que "high".
          detail: "auto",
        },
      });
    } else {
      content.push({
        type: "text",
        text:
          "Document PDF reçu. Si tu ne peux pas le lire correctement, mets null " +
          "pour les champs dépendant de ce document. Préférer une photo/scan image.",
      });
    }
  }

  const model = process.env.OPENAI_OCR_MODEL?.trim() || "gpt-4o-mini";
  const requestBody = JSON.stringify({
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content },
    ],
  });

  let lastFailure: string | null = null;

  for (let attempt = 1; attempt <= OPENAI_MAX_ATTEMPTS; attempt++) {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY!.trim()}`,
        "Content-Type": "application/json",
      },
      body: requestBody,
    });

    if (response.ok) {
      const json = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const raw = json.choices?.[0]?.message?.content ?? "{}";

      let parsed: {
        fields?: Array<Record<string, unknown>>;
        notes?: string | null;
      };
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error("Réponse OCR illisible (JSON invalide).");
      }

      const allowed = new Set<string>(fieldNames);
      const fields: OcrExtractionResult["fields"] = [];

      for (const row of parsed.fields ?? []) {
        const name = String(row.field_name ?? "");
        if (!allowed.has(name)) continue;
        fields.push({
          field_name: name as ContractFieldName,
          value: asNullableString(row.value),
          confidence: asConfidence(row.confidence),
          source_document: String(row.source_document ?? "unknown"),
        });
      }

      return {
        fields,
        rawNotes: asNullableString(parsed.notes),
        provider: "openai",
      };
    }

    const body = await response.text();
    console.error(
      "[extractContractFieldsFromDocuments]",
      response.status,
      `attempt=${attempt}/${OPENAI_MAX_ATTEMPTS}`,
      body
    );
    lastFailure = openaiFailureMessage(response.status, body);

    // Auth errors : pas de retry, message clair.
    if (response.status === 401 || response.status === 403) {
      return {
        fields: [],
        rawNotes: lastFailure,
        provider: "none",
      };
    }

    if (
      OPENAI_RETRYABLE_STATUSES.has(response.status) &&
      attempt < OPENAI_MAX_ATTEMPTS
    ) {
      await sleep(backoffDelayMs(attempt, response.headers.get("retry-after")));
      continue;
    }

    // Quota / rate-limit / erreur serveur : repli soft pour saisie manuelle.
    return {
      fields: [],
      rawNotes: lastFailure,
      provider: "none",
    };
  }

  return {
    fields: [],
    rawNotes:
      lastFailure ??
      "Extraction OCR indisponible. Saisie manuelle requise.",
    provider: "none",
  };
}

/**
 * Compare les champs multi-sources et marque les incohérences.
 * Conflit → value = null + needs_review = true.
 */
export function mergeExtractedFieldsWithConsistency(
  reservationId: string,
  extracted: OcrExtractionResult["fields"]
): ExtractedFieldRecord[] {
  const byField = new Map<string, OcrExtractionResult["fields"]>();

  for (const item of extracted) {
    const list = byField.get(item.field_name) ?? [];
    list.push(item);
    byField.set(item.field_name, list);
  }

  return CONTRACT_FIELD_DEFS.map((def) => {
    const candidates = (byField.get(def.name) ?? []).filter(
      (item) => item.value != null && item.value.trim() !== ""
    );

    if (candidates.length === 0) {
      return {
        reservation_id: reservationId,
        field_name: def.name,
        value: null,
        confidence: "unknown" as const,
        source_document: null,
        status: "pending" as const,
        needs_review: true,
        inconsistency_note: null,
      };
    }

    const unique = new Map<string, (typeof candidates)[number]>();
    for (const candidate of candidates) {
      const key = normalizeFieldValue(candidate.value);
      if (!unique.has(key)) unique.set(key, candidate);
    }

    if (unique.size > 1) {
      const details = [...unique.values()]
        .map((item) => `${item.source_document}: ${item.value}`)
        .join(" | ");
      return {
        reservation_id: reservationId,
        field_name: def.name,
        value: null,
        confidence: "low" as const,
        source_document: null,
        status: "pending" as const,
        needs_review: true,
        inconsistency_note: `Incohérence détectée — ${details}`,
      };
    }

    const winner = [...unique.values()][0];
    return {
      reservation_id: reservationId,
      field_name: def.name,
      value: winner.value,
      confidence: winner.confidence,
      source_document: winner.source_document,
      status: "pending" as const,
      needs_review: winner.confidence !== "high",
      inconsistency_note: null,
    };
  });
}
