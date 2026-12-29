const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "by",
  "date",
  "displayed",
  "for",
  "from",
  "has",
  "have",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "should",
  "shown",
  "that",
  "the",
  "their",
  "to",
  "visible",
  "with",
]);

const PHRASE_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\bmonthly clinical contact\b/gi, "MCC"],
  [/\breadmit risk\b/gi, "READMIT_RISK"],
  [/\bhigh hospitalization risk category\b/gi, "HIGH_HOSP_RISK"],
  [/\brn dashboard\b/gi, "RN_DASHBOARD"],
  [/\bdue date\b/gi, "DUE_DATE"],
  [/\bflags?\b/gi, "FLAGS"],
  [/\ball viewers?\b/gi, "ALL_VIEWERS"],
  [/\bviewer\b/gi, "VIEWER"],
  [/\bpatients?\b/gi, "PATIENT"],
  [/\bcontacts?\b/gi, "CONTACT"],
  [/\bactivity\b/gi, "ACTIVITY"],
];

const VERB_MAP: Record<string, string> = {
  displayed: "DISPLAYED",
  displays: "DISPLAYED",
  display: "DISPLAYED",
  visible: "VISIBLE",
  show: "VISIBLE",
  shown: "VISIBLE",
  verify: "",
  verifies: "",
  verified: "",
  validate: "",
  validates: "",
  validated: "",
};

export const normalizeGeneratedName = (value: string) => {
  if (!value) return "";
  return value
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
};

const tokenize = (value: string) =>
  value
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

const compactToken = (token: string) => {
  const upper = token.toUpperCase();
  if (upper.length <= 4) return upper;
  return upper.replace(/[AEIOU]/g, "").slice(0, 6) || upper.slice(0, 6);
};

const dedupe = (items: string[]) => Array.from(new Set(items.filter(Boolean)));

const applyPhraseReplacements = (input: string) => {
  let next = input;
  for (const [pattern, replacement] of PHRASE_REPLACEMENTS) {
    next = next.replace(pattern, ` ${replacement} `);
  }
  return next;
};

const buildKeywordTokens = (description: string) => {
  const replaced = applyPhraseReplacements(description);
  return tokenize(replaced)
    .map((token) => VERB_MAP[token.toLowerCase()] ?? token.toUpperCase())
    .filter((token) => token && !STOP_WORDS.has(token.toLowerCase()))
    .map((token) => normalizeGeneratedName(token))
    .filter(Boolean);
};

const scoreToken = (token: string) => {
  if (token === "FLAGS" || token === "MCC" || token === "DUE_DATE") return 100;
  if (token.includes("RISK") || token.includes("VIEWER")) return 80;
  if (token.length <= 3) return 20;
  return 50;
};

export const generateShortNameAlternatives = (description: string, scenarioName?: string) => {
  const trimmed = description.trim();
  if (!trimmed) return [];

  const keywordTokens = dedupe(buildKeywordTokens(trimmed));
  const ranked = [...keywordTokens].sort((a, b) => scoreToken(b) - scoreToken(a));
  const condensed = ranked.map(compactToken);
  const scenarioHint = normalizeGeneratedName(scenarioName || "");
  const upperDescription = trimmed.toUpperCase();

  const patternMatches = dedupe([
    upperDescription.includes("MONTHLY CLINICAL CONTACT") && upperDescription.includes("DUE DATE")
      ? "MCC_DUE_DATE"
      : "",
    upperDescription.includes("FLAG") &&
    (upperDescription.includes("VISIBLE") || upperDescription.includes("SHOW")) &&
    (upperDescription.includes("ALL VIEWER") || upperDescription.includes("ANY VIEWER"))
      ? "FLAGS_VISIBLE_ALL_VIEWERS"
      : "",
    upperDescription.includes("READMIT RISK") && upperDescription.includes("DUE DATE")
      ? "READMIT_RISK_DUE_DATE"
      : "",
  ]);

  return dedupe([
    ...patternMatches,
    ranked.slice(0, 3).join("_"),
    ranked.slice(0, 2).concat(condensed.slice(2, 3)).filter(Boolean).join("_"),
    condensed.slice(0, 3).join("_"),
    ranked.filter((token) => !token.includes("DASHBOARD")).slice(0, 3).join("_"),
    ranked.filter((token) => token !== "DISPLAYED" && token !== "VISIBLE").slice(0, 3).join("_"),
    condensed.slice(0, 2).join("_"),
    scenarioHint ? `${scenarioHint}_${ranked.slice(0, 2).join("_")}` : "",
  ])
    .map((value) => normalizeGeneratedName(value))
    .filter((value) => value.length > 0)
    .filter((value) => value !== scenarioHint)
    .slice(0, 5);
};

