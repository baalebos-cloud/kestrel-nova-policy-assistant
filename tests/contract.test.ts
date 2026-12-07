import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { app } from "../server.ts";
import {
  loadPolicies,
  normalizeForQuoteMatch,
  verifyQuoteInDocument,
} from "../src/server/policyLoader.ts";

describe("Policy Loader & Verbatim Quote Verifier", () => {
  const policies = loadPolicies();

  it("loads all 10 policy documents and 48 sections", () => {
    assert.equal(policies.length, 10);
    const totalSections = policies.reduce((sum, doc) => sum + doc.sections.length, 0);
    assert.equal(totalSections, 48);
    assert.equal(policies[0].doc_id, "01_annual_leave_policy");
    assert.equal(policies[9].doc_id, "10_working_hours_and_overtime_policy");
  });

  it("verifies verbatim quotes ignoring markdown bold and bullet formatting", () => {
    const travelDoc = policies.find((d) => d.doc_id === "04_business_travel_policy");
    assert.ok(travelDoc);

    const check = verifyQuoteInDocument(
      travelDoc,
      "4",
      "Domestic hotels: maximum NGN 80,000 per night."
    );
    assert.ok(check);
    assert.equal(check.valid, true);
    assert.equal(check.matchedSection, "4");
    assert.equal(check.verbatimQuote, "Domestic hotels: maximum **NGN 80,000 per night**.");
  });

  it("rejects fabricated or ungrounded quotes", () => {
    const leaveDoc = policies.find((d) => d.doc_id === "01_annual_leave_policy");
    assert.ok(leaveDoc);

    const fabricated = verifyQuoteInDocument(
      leaveDoc,
      "3",
      "Employees receive 45 days of unlimited sabbatical leave."
    );
    assert.equal(fabricated, null);
  });

  it("normalizes markdown tokens and whitespace consistently", () => {
    const normalized = normalizeForQuoteMatch("- **Tuesday and Thursday**   are anchor days.");
    assert.equal(normalized, "Tuesday and Thursday are anchor days.");
  });
});

describe("API Contract Validation (/health & /ask)", () => {
  let server: ReturnType<typeof app.listen>;
  let baseUrl = "";

  before(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("GET /health returns 200 { status: 'ok' }", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const body = await res.json();
    assert.deepEqual(body, { status: "ok" });
  });

  it("POST /ask returns 422 when question is missing", async () => {
    const res = await fetch(`${baseUrl}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 422);
    const body = (await res.json()) as { error?: string };
    assert.ok(typeof body.error === "string" && body.error.length > 0);
  });

  it("POST /ask returns 422 when question is empty or whitespace", async () => {
    const res = await fetch(`${baseUrl}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "   " }),
    });
    assert.equal(res.status, 422);
  });

  it("POST /ask returns 422 when question exceeds 1000 characters", async () => {
    const res = await fetch(`${baseUrl}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "a".repeat(1001) }),
    });
    assert.equal(res.status, 422);
  });

  it("POST /ask returns 400 on malformed JSON", async () => {
    const res = await fetch(`${baseUrl}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{invalid-json",
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error?: string };
    assert.ok(typeof body.error === "string");
  });
});

describe("Deliverable Integrity (results.csv)", () => {
  it("contains all 15 questions and valid policy doc_id#section references", () => {
    const policies = loadPolicies();
    const validRefs = new Set(
      policies.flatMap((doc) => doc.sections.map((s) => `${doc.doc_id}#${s.section}`))
    );

    const resultsRaw = fs.readFileSync(path.resolve(process.cwd(), "results.csv"), "utf-8");
    const lines = resultsRaw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    assert.equal(lines.length, 16, "Expected 1 header row + 15 question rows");

    for (const line of lines.slice(1)) {
      const match = line.match(/^(\d+),/);
      assert.ok(match, `Invalid row format: ${line}`);
      // Verify every citation reference in the row maps to a real doc_id#section
      const refs = line.match(/\d{2}_[a-z_]+#\d+/g) ?? [];
      for (const ref of refs) {
        assert.ok(validRefs.has(ref), `Invalid citation ref in results.csv: ${ref}`);
      }
    }
  });
});
