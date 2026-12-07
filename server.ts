import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { ragEngine } from "./src/server/ragEngine.ts";

export const app = express();
const PORT = Number(process.env.PORT) || 8000;

app.use(express.json({ limit: "100kb" }));

// Catch malformed JSON bodies cleanly per API_CONTRACT.md
app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ error: "Invalid JSON payload." });
    return;
  }
  next(err);
});

// GET /health — API_CONTRACT.md
app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({ status: "ok" });
});

// POST /ask — API_CONTRACT.md
app.post("/ask", async (req: Request, res: Response) => {
  const rawQuestion = req.body?.question;

  if (typeof rawQuestion !== "string") {
    res.status(422).json({ error: "Field 'question' is required and must be a string." });
    return;
  }

  const trimmed = rawQuestion.trim();
  if (trimmed.length === 0) {
    res.status(422).json({ error: "Field 'question' must not be empty." });
    return;
  }

  if (rawQuestion.length > 1000) {
    res.status(422).json({ error: "Field 'question' must not exceed 1000 characters." });
    return;
  }

  try {
    const timeoutMs = 55_000;
    const result = await Promise.race([
      ragEngine.ask(rawQuestion),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("Request timed out after 55 seconds.")), timeoutMs)
      ),
    ]);
    res.status(200).json(result);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to process policy question.";
    res.status(500).json({ error: message });
  }
});

// Helper endpoints for the interactive policy browser and evaluation inspector UI
app.get("/api/policies", (_req: Request, res: Response) => {
  try {
    const policies = ragEngine.getPolicies();
    res.status(200).json({ policies });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to load policies.";
    res.status(500).json({ error: message });
  }
});

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

app.get("/api/test-suite", (_req: Request, res: Response) => {
  try {
    const questionsPath = path.resolve(process.cwd(), "test_questions.csv");
    const resultsPath = path.resolve(process.cwd(), "results.csv");

    const questions: Array<{ id: string; question: string }> = [];
    if (fs.existsSync(questionsPath)) {
      const lines = fs
        .readFileSync(questionsPath, "utf-8")
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      for (const line of lines.slice(1)) {
        const [id, question] = parseCsvLine(line);
        if (id && question !== undefined) {
          questions.push({ id, question });
        }
      }
    }

    const results: Array<{
      id: string;
      question: string;
      answered: boolean;
      answer: string;
      citations: string;
      outcome: string;
      notes: string;
    }> = [];

    if (fs.existsSync(resultsPath)) {
      const lines = fs
        .readFileSync(resultsPath, "utf-8")
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      for (const line of lines.slice(1)) {
        const [id, question, answered, answer, citations, outcome, notes] = parseCsvLine(line);
        if (id) {
          results.push({
            id,
            question: question ?? "",
            answered: answered === "true",
            answer: answer ?? "",
            citations: citations ?? "",
            outcome: outcome ?? "",
            notes: notes ?? "",
          });
        }
      }
    }

    res.status(200).json({ questions, results });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to load test suite.";
    res.status(500).json({ error: message });
  }
});

async function startServer() {
  // Pre-warm the policy vector store in the background (non-blocking if key is absent on boot)
  ragEngine.ensureInitialized().catch((err) => {
    console.warn("[RAG] Initial index warm-up skipped/deferred:", err instanceof Error ? err.message : err);
  });

  if (process.env.NODE_ENV === "production") {
    const distDir = path.resolve(process.cwd(), "dist");
    const indexHtml = path.join(distDir, "index.html");
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
    }
    app.get("/{*path}", (_req: Request, res: Response) => {
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(200).json({ status: "ok", service: "Kestrel Nova Policy Q&A API" });
      }
    });
  } else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Kestrel Nova Policy Q&A server listening on http://0.0.0.0:${PORT}`);
  });
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  startServer();
}
