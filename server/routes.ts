import type { Express } from "express";
import { createServer, type Server } from "http";
import { mkdir, readFile, writeFile } from "fs/promises";
import path from "path";
import { and, eq, sql } from "drizzle-orm";
import { getDb } from "./db";
import { cernerCredentials } from "@shared/schema";
import {
  generateShortNameAlternatives,
  normalizeGeneratedName,
} from "@shared/test-case-name-generator";

const BASE25_LETTERS = "ABCDEFGHJKLMNOPQRSTUVWXYZ";
const BASE25_INDEX = Object.fromEntries(
  BASE25_LETTERS.split("").map((char, index) => [char, index]),
);
const TRACKED_ENVIRONMENTS = ["Build", "Release", "Cert"] as const;
type TrackedEnvironment = (typeof TRACKED_ENVIRONMENTS)[number];
const defaultSequence: Record<TrackedEnvironment, string> = {
  Build: "AAAA",
  Release: "AAAA",
  Cert: "AAAA",
};
const sequenceFilePath = path.resolve(
  process.cwd(),
  "data",
  "patient-name-sequence.json",
);
const inMemorySequence: Record<TrackedEnvironment, string> = {
  ...defaultSequence,
};
let sequenceInitialized = false;
let dbSequenceInitialized = false;
const DEFAULT_OLLAMA_MODEL = process.env.OLLAMA_MODEL || "qwen3:4b";

const dedupe = (items: string[]) => Array.from(new Set(items.filter(Boolean)));

const extractNamesFromText = (value: string) =>
  dedupe(
    value
      .split(/[\n,]+/)
      .map((line) => normalizeGeneratedName(line))
      .filter((line) => line.length > 0),
  );

const buildOllamaPrompt = (scenarioName: string, description: string, ruleSuggestions: string[]) => `
You create short enterprise test case names.

Rules:
- Return only candidate names, one per line.
- Use uppercase letters and underscores only.
- Keep each name short, usually 2 to 4 tokens.
- Do not explain anything.
- Prefer domain abbreviations when they help readability.
- Avoid generic one-word outputs like VERIFY, MONTHLY, CLINICAL, TEST, CHECK.

Scenario name:
${scenarioName || "N/A"}

Full description:
${description}

Candidate names:
${ruleSuggestions.map((name, index) => `${index + 1}. ${name}`).join("\n")}

Use the candidate list as hints, but you may generate better names if needed.

Return the best 4 names, ordered best to worst.
`.trim();

const requestOllamaSuggestions = async (
  scenarioName: string,
  description: string,
  ruleSuggestions: string[],
  model = DEFAULT_OLLAMA_MODEL,
) => {
  const response = await fetch("http://127.0.0.1:11434/api/generate", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      prompt: buildOllamaPrompt(scenarioName, description, ruleSuggestions),
      stream: true,
      options: {
        temperature: 0.3,
        num_predict: 120,
      },
    }),
  });

  if (!response.ok) {
    throw new Error(`Ollama request failed with status ${response.status}`);
  }

  if (!response.body) {
    throw new Error("Ollama response body is missing");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let combinedResponse = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      const chunk = JSON.parse(trimmed) as { response?: string };
      combinedResponse += chunk.response || "";
    }
  }

  if (buffer.trim()) {
    const finalChunk = JSON.parse(buffer.trim()) as { response?: string };
    combinedResponse += finalChunk.response || "";
  }

  return extractNamesFromText(combinedResponse);
};

const isTrackedEnvironment = (value: string): value is TrackedEnvironment =>
  (TRACKED_ENVIRONMENTS as readonly string[]).includes(value);

const isValidBase25Name = (value: string) =>
  value.length === 4 &&
  /^[A-Z]{4}$/.test(value) &&
  value.split("").every((char) => char in BASE25_INDEX);

const decodeBase25 = (value: string) => {
  let total = 0;
  for (const char of value) {
    total = total * 25 + (BASE25_INDEX[char] ?? 0);
  }
  return total;
};

const encodeBase25 = (value: number) => {
  let n = value;
  const out = ["A", "A", "A", "A"];
  for (let i = 3; i >= 0; i -= 1) {
    out[i] = BASE25_LETTERS[n % 25];
    n = Math.floor(n / 25);
  }
  return n > 0 ? null : out.join("");
};

const loadSequenceFromFile = async () => {
  try {
    const raw = await readFile(sequenceFilePath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<Record<TrackedEnvironment, string>>;
    for (const env of TRACKED_ENVIRONMENTS) {
      const candidate = String(parsed?.[env] || "").toUpperCase().trim();
      if (isValidBase25Name(candidate)) {
        inMemorySequence[env] = candidate;
      }
    }
  } catch {
    // Keep defaults if file is missing/invalid; we'll write on first update.
  }
};

const saveSequenceToFile = async () => {
  await mkdir(path.dirname(sequenceFilePath), { recursive: true });
  await writeFile(
    sequenceFilePath,
    JSON.stringify(inMemorySequence, null, 2),
    "utf-8",
  );
};

const isDatabaseConfigured = () => Boolean(process.env.DATABASE_URL);

const ensureSequenceTable = async () => {
  if (dbSequenceInitialized || !isDatabaseConfigured()) return;
  const db = getDb();
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS patient_name_sequence (
      environment TEXT PRIMARY KEY,
      start_name TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  for (const environment of TRACKED_ENVIRONMENTS) {
    await db.execute(sql`
      INSERT INTO patient_name_sequence (environment, start_name)
      VALUES (${environment}, ${defaultSequence[environment]})
      ON CONFLICT (environment) DO NOTHING
    `);
  }

  dbSequenceInitialized = true;
};

const loadSequenceFromDatabase = async () => {
  if (!isDatabaseConfigured()) return false;

  try {
    await ensureSequenceTable();
    const db = getDb();
    const result = await db.execute(sql`
      SELECT environment, start_name
      FROM patient_name_sequence
    `);

    const rows = ((result as any)?.rows ?? []) as Array<{
      environment: string;
      start_name: string;
    }>;

    for (const row of rows) {
      const environment = String(row.environment || "");
      const startName = String(row.start_name || "").toUpperCase().trim();
      if (isTrackedEnvironment(environment) && isValidBase25Name(startName)) {
        inMemorySequence[environment] = startName;
      }
    }

    return true;
  } catch (err) {
    console.error("Failed to load patient name sequence from database", err);
    return false;
  }
};

const saveSequenceToDatabase = async () => {
  if (!isDatabaseConfigured()) return false;

  try {
    await ensureSequenceTable();
    const db = getDb();
    for (const environment of TRACKED_ENVIRONMENTS) {
      await db.execute(sql`
        INSERT INTO patient_name_sequence (environment, start_name, updated_at)
        VALUES (${environment}, ${inMemorySequence[environment]}, NOW())
        ON CONFLICT (environment)
        DO UPDATE SET
          start_name = EXCLUDED.start_name,
          updated_at = NOW()
      `);
    }
    return true;
  } catch (err) {
    console.error("Failed to persist patient name sequence to database", err);
    return false;
  }
};

const loadSequence = async () => {
  if (sequenceInitialized) return;

  const loadedFromDb = await loadSequenceFromDatabase();
  if (!loadedFromDb) {
    await loadSequenceFromFile();
  }
  sequenceInitialized = true;
};

const saveSequence = async () => {
  const savedToDb = await saveSequenceToDatabase();
  if (savedToDb) return;
  await saveSequenceToFile();
};

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // put application routes here
  // prefix all routes with /api

  // use storage to perform CRUD operations on the storage interface
  // e.g. storage.insertUser(user) or storage.getUserByUsername(username)

  const seedCredentials = async () => {
    const db = getDb();
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS cerner_credentials (
        serial_no INTEGER PRIMARY KEY,
        "user" TEXT NOT NULL,
        environment TEXT NOT NULL,
        username TEXT NOT NULL,
        password TEXT NOT NULL
      )
    `);

    const existing = await db
      .select({ serialNo: cernerCredentials.serialNo })
      .from(cernerCredentials)
      .limit(1);
    if (existing.length > 0) return;

    const dbaUsername = process.env.CERNER_CERT_DBA_USERNAME;
    const dbaPassword = process.env.CERNER_CERT_DBA_PASSWORD;
    const npUsername = process.env.CERNER_CERT_NP_USERNAME;
    const npPassword = process.env.CERNER_CERT_NP_PASSWORD;
    if (!dbaUsername || !dbaPassword || !npUsername || !npPassword) {
      throw new Error(
        "Cerner credential seed environment variables are not configured.",
      );
    }

    await db.insert(cernerCredentials).values([
      {
        serialNo: 1,
        user: "DBA",
        environment: "Cert",
        username: dbaUsername,
        password: dbaPassword,
      },
      {
        serialNo: 2,
        user: "NP",
        environment: "Cert",
        username: npUsername,
        password: npPassword,
      },
    ]);
  };

  const parseBasicAuth = (header?: string) => {
    if (!header || !header.startsWith("Basic ")) return null;
    const base64 = header.slice("Basic ".length).trim();
    let decoded = "";
    try {
      decoded = Buffer.from(base64, "base64").toString("utf8");
    } catch {
      return null;
    }
    const separatorIndex = decoded.indexOf(":");
    if (separatorIndex === -1) return null;
    return {
      user: decoded.slice(0, separatorIndex),
      pass: decoded.slice(separatorIndex + 1),
    };
  };

  app.get("/api/health", (_req, res) => {
    return res.status(200).json({ status: "ok" });
  });

  app.get("/api/GetCernerCredentials", async (req, res) => {
    const basicUser = process.env.CERNER_API_USERNAME;
    const basicPass = process.env.CERNER_API_PASSWORD;
    if (!basicUser || !basicPass) {
      console.error("Cerner API authentication environment variables are missing");
      return res.status(503).json({ message: "Service is not configured" });
    }

    const auth = parseBasicAuth(req.headers.authorization);
    if (!auth || auth.user !== basicUser || auth.pass !== basicPass) {
      res.setHeader("WWW-Authenticate", 'Basic realm="GetCernerCredentials"');
      return res.status(401).json({ message: "Unauthorized" });
    }

    const user = String(req.query.user || "").trim();
    const environment = String(req.query.environment || "").trim();
    if (!user || !environment) {
      return res.status(400).json({ message: "Missing required query parameters: user, environment" });
    }

    try {
      await seedCredentials();
      const db = getDb();
      const rows = await db
        .select()
        .from(cernerCredentials)
        .where(
          and(
            sql`lower(${cernerCredentials.user}) = ${user.toLowerCase()}`,
            sql`lower(${cernerCredentials.environment}) = ${environment.toLowerCase()}`
          )
        )
        .limit(1);

      const match = rows[0];
      if (!match) {
        return res.status(404).json({ message: "Credentials not found" });
      }

      return res.status(200).json({
        user: match.user,
        environment: match.environment,
        username: match.username,
        password: match.password,
      });
    } catch (err) {
      console.error("Failed to fetch credentials", err);
      const message =
        err instanceof Error && err.message.includes("DATABASE_URL")
          ? "DATABASE_URL is not configured for database access."
          : "Internal Server Error";
      return res.status(500).json({ message });
    }
  });

  app.get("/api/patient-name-sequence", async (_req, res) => {
    await loadSequence();
    return res.status(200).json(inMemorySequence);
  });

  app.post("/api/patient-name-sequence/advance", async (req, res) => {
    await loadSequence();

    const payload = req.body as {
      batches?: Array<{ environment: string; startName: string; count: number }>;
    };
    const batches = Array.isArray(payload?.batches) ? payload.batches : [];

    if (batches.length === 0) {
      return res.status(400).json({ message: "batches is required" });
    }

    const nextByEnv: Partial<Record<TrackedEnvironment, string>> = {};
    for (const batch of batches) {
      if (!isTrackedEnvironment(batch.environment)) continue;
      const startName = String(batch.startName || "").toUpperCase().trim();
      const count = Number(batch.count);

      if (!isValidBase25Name(startName)) {
        return res.status(400).json({
          message: `Invalid startName for ${batch.environment}: ${batch.startName}`,
        });
      }
      if (!Number.isInteger(count) || count <= 0) {
        return res.status(400).json({
          message: `Invalid count for ${batch.environment}: ${batch.count}`,
        });
      }

      const nextEncoded = encodeBase25(decodeBase25(startName) + count);
      if (!nextEncoded) {
        return res.status(400).json({
          message: `Name sequence overflow for ${batch.environment}`,
        });
      }

      const current = nextByEnv[batch.environment];
      if (!current || decodeBase25(nextEncoded) > decodeBase25(current)) {
        nextByEnv[batch.environment] = nextEncoded;
      }
    }

    const entries = Object.entries(nextByEnv) as Array<[TrackedEnvironment, string]>;
    if (entries.length === 0) {
      return res.status(200).json(inMemorySequence);
    }

    for (const [environment, nextStartName] of entries) {
      inMemorySequence[environment] = nextStartName;
    }

    try {
      await saveSequence();
    } catch (err) {
      console.error("Failed to persist patient name sequence file", err);
      return res.status(500).json({
        message: "Failed to persist patient name sequence.",
      });
    }

    return res.status(200).json(inMemorySequence);
  });

  app.post("/api/test-case-name/suggest", async (req, res) => {
    const payload = req.body as {
      scenarioName?: string;
      description?: string;
      model?: string;
    };

    const scenarioName = String(payload?.scenarioName || "").trim();
    const description = String(payload?.description || "").trim();
    const model = String(payload?.model || DEFAULT_OLLAMA_MODEL).trim() || DEFAULT_OLLAMA_MODEL;

    if (!description) {
      return res.status(400).json({ message: "description is required" });
    }

    const ruleSuggestions = generateShortNameAlternatives(description, scenarioName);
    if (!ruleSuggestions.length) {
      return res.status(200).json({
        source: "rules",
        model,
        suggestions: [],
      });
    }

    try {
      const modelSuggestions = await requestOllamaSuggestions(
        scenarioName,
        description,
        ruleSuggestions,
        model,
      );

      const suggestions = dedupe([
        ...modelSuggestions,
        ...ruleSuggestions,
      ]).slice(0, 5);

      return res.status(200).json({
        source: modelSuggestions.length > 0 ? "hybrid" : "rules",
        model,
        suggestions,
      });
    } catch (error) {
      console.error("Falling back to rules-only suggestions", error);
      return res.status(200).json({
        source: "rules",
        model,
        suggestions: ruleSuggestions,
      });
    }
  });

  return httpServer;
}
