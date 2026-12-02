import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { address, compile, digest, drawing, id, key, resolve, target } from "../drawings/catalog.ts";
import type { EditionInput, Target } from "../drawings/catalog.ts";
import { activeDrawings, clashes } from "../review/assessment.ts";
import type { ReviewState } from "../review/assessment.ts";
import { issue } from "../release/package.ts";
import type { IssuedPackage } from "../release/package.ts";

export interface Conflict {
  serial: number;
  batch: string;
  target: Target;
  fingerprint: string;
  decision: "accepted" | "revise";
  note: string;
  against: number;
}
export interface BatchItemResult {
  index: number;
  target?: string;
  status: "recorded" | "conflict" | "rejected";
  serial?: number;
  against?: number;
  reason?: string;
}
export interface BatchResult {
  batch: string;
  generation: number;
  results: BatchItemResult[];
  replayed?: boolean;
}
export interface BatchRecord {
  id: string;
  digest: string;
  result: Omit<BatchResult, "replayed">;
}
export interface Workspace extends ReviewState {
  generation: number;
  packages: IssuedPackage[];
  conflicts: Conflict[];
  batches: Record<string, BatchRecord>;
}
export interface Seed {
  drawings: EditionInput[];
  active: Record<string, string>;
  accepted: Target[];
}

export class StaleGeneration extends Error {
  constructor() { super("Workspace changed. Reload the candidate and try again."); }
}

function seedWorkspace(seed: Seed): Workspace {
  const catalog = seed.drawings.map(compile);
  if (new Set(catalog.map(item => `${item.sheet}/${item.edition}`)).size !== catalog.length) {
    throw new Error("Duplicate edition in initial catalog");
  }
  const reviews = seed.accepted.map((ref, index) => {
    const found = resolve(catalog, ref);
    if (!found) throw new Error("Seed approval references an unknown component");
    return {
      serial: index + 1,
      target: address(found.sheet, found.part),
      fingerprint: found.part.fingerprint,
      decision: "accepted" as const,
      note: "Approved in the opening coordination round."
    };
  });
  const workspace = {
    catalog, active: seed.active, reviews, resolutions: [], packages: [], conflicts: [], batches: {},
    generation: reviews.length
  };
  activeDrawings(workspace);
  return workspace;
}

function readWorkspace(file: string): Workspace | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Workspace;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

type Body = Record<string, unknown>;
export type Command = "import" | "select" | "review" | "resolve" | "issue" | "batch";

function note(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 1000) {
    throw new Error("Provide a review note up to 1000 characters");
  }
  return value.trim();
}

function conclusion(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Conclusion must be an object");
  const input = raw as Record<string, unknown>;
  const ref = target(input.target);
  if (typeof input.fingerprint !== "string" || !/^[a-f\d]{64}$/.test(input.fingerprint)) {
    throw new Error("Geometry fingerprint required");
  }
  if (input.decision !== "accepted" && input.decision !== "revise") throw new Error("Invalid review decision");
  return { target: ref, fingerprint: input.fingerprint, decision: input.decision, note: note(input.note) };
}

export class Store {
  private state: Workspace;
  private file: string;

  constructor(file: string, seed: Seed) {
    this.file = file;
    this.state = readWorkspace(file) ?? seedWorkspace(seed);
    this.state.conflicts ??= [];
    this.state.batches ??= {};
  }

  snapshot(): Workspace { return structuredClone(this.state); }

  private save(next: Workspace): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(next, null, 2), { encoding: "utf8", flag: "wx" });
      renameSync(temp, this.file);
    } finally {
      rmSync(temp, { force: true });
    }
    this.state = next;
  }

  apply(command: "batch", body: Body): BatchResult;
  apply(command: Exclude<Command, "batch">, body: Body): { generation: number; issued: string | undefined };
  apply(command: Command, body: Body) {
    if (command === "batch") return this.applyBatch(body);
    if (body.generation !== this.state.generation) throw new StaleGeneration();
    const state = this.snapshot();
    const serial = state.generation + 1;
    let issued: IssuedPackage | undefined;

    switch (command) {
      case "import": {
        const next = compile(body.drawing as EditionInput);
        if (drawing(state.catalog, next.sheet, next.edition)) throw new Error("Edition already exists");
        state.catalog.push(next);
        break;
      }
      case "select": {
        const sheet = id(body.sheet);
        const edition = id(body.edition);
        if (!drawing(state.catalog, sheet, edition)) throw new Error("Unknown drawing edition");
        state.active[sheet] = edition;
        break;
      }
      case "review": {
        const ref = target(body.target);
        const found = resolve(state.catalog, ref);
        if (!found || state.active[ref.sheet] !== ref.edition || found.part.fingerprint !== body.fingerprint) {
          throw new Error("Review target does not match the selected drawing");
        }
        const decision = body.decision;
        if (decision !== "accepted" && decision !== "revise") throw new Error("Invalid review decision");
        state.reviews.push({ serial, target: ref, fingerprint: found.part.fingerprint, note: note(body.note), decision });
        break;
      }
      case "resolve": {
        const clash = clashes(activeDrawings(state)).find(item => item.id === body.clash);
        if (!clash) throw new Error("Clash is outside the selected drawing set");
        state.resolutions.push({ serial, clash: clash.id, note: note(body.note) });
        break;
      }
      case "issue": {
        issued = issue(state, state.generation, new Date().toISOString());
        state.packages.push(issued);
        break;
      }
    }
    state.generation = serial;
    this.save(state);
    return { generation: serial, issued: issued?.id };
  }

  // An offline batch is uploaded after the fact, so it is not tied to the
  // current generation: each conclusion is checked against the catalog as it
  // stands, and the batch ID makes the upload safe to retry.
  private applyBatch(body: Body): BatchResult {
    const batchId = id(body.batchId);
    const content = digest(body.items ?? null);
    const existing = this.state.batches[batchId];
    if (existing) {
      if (existing.digest !== content) throw new Error("Batch ID was already used for different conclusions");
      return { ...structuredClone(existing.result), replayed: true };
    }
    if (!Array.isArray(body.items) || body.items.length === 0) {
      throw new Error("Batch carries a non-empty items list");
    }

    const state = this.snapshot();
    const results: BatchItemResult[] = [];
    let serial = state.generation;
    body.items.forEach((raw, index) => {
      let item: ReturnType<typeof conclusion>;
      try {
        item = conclusion(raw);
      } catch (error) {
        results.push({ index, status: "rejected", reason: error instanceof Error ? error.message : "Invalid conclusion" });
        return;
      }
      const at = key(item.target);
      const found = resolve(state.catalog, item.target);
      if (!found) {
        results.push({ index, target: at, status: "rejected", reason: "Unknown component edition" });
        return;
      }
      if (found.part.fingerprint !== item.fingerprint) {
        results.push({ index, target: at, status: "rejected", reason: "Fingerprint does not match the addressed component" });
        return;
      }
      const prior = state.reviews.findLast(review => key(review.target) === at);
      if (prior) {
        state.conflicts.push({ serial: ++serial, batch: batchId, ...item, against: prior.serial });
        results.push({ index, target: at, status: "conflict", serial, against: prior.serial });
        return;
      }
      state.reviews.push({ serial: ++serial, ...item });
      results.push({ index, target: at, status: "recorded", serial });
    });
    state.generation = serial;
    const result = { batch: batchId, generation: serial, results };
    state.batches[batchId] = { id: batchId, digest: content, result: structuredClone(result) };
    this.save(state);
    return result;
  }
}
