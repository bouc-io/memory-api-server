import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * The read-only prompt registry over the real promptset: list, get and render
 * one prompt (404 on an unknown id), the promptset handle, and a 500 envelope
 * when the registry throws.
 */

const { fakeReq, recordingRes } = await vi.hoisted(
  () => import("../test/helpers"),
);
const fail = vi.hoisted(() => ({ on: false }));

vi.mock("../prompts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../prompts")>();
  const guard =
    <A extends unknown[], R>(fn: (...a: A) => R) =>
    (...a: A): R => {
      if (fail.on) throw new Error("registry broken");
      return fn(...a);
    };
  return {
    ...actual,
    listPrompts: guard(actual.listPrompts),
    getPrompt: guard(actual.getPrompt),
  };
});
vi.mock("../prompts/fixtureRender", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../prompts/fixtureRender")>();
  return {
    renderWithFixture: (id: string) => {
      if (fail.on) throw new Error("render broken");
      return actual.renderWithFixture(id);
    },
  };
});

const { PromptController: C } = await import("./prompt.controller");
const { listPrompts, PROMPTSET_HASH } = await import("../prompts");

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(handler: Handler, id?: string) {
  const r = recordingRes();
  await handler(fakeReq({ params: { id } }), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];

const ID = "compression.system";

beforeEach(() => {
  fail.on = false;
});

describe("PromptController", () => {
  it("lists every prompt with the promptset handle", async () => {
    const body = bodyOf(await call(C.list));
    expect(body.promptset_hash).toBe(PROMPTSET_HASH);
    expect(body.count).toBe(listPrompts().length);
    expect(body.prompts.map((p: { id: string }) => p.id)).toContain(ID);
    for (const p of body.prompts) expect(Array.isArray(p.variables)).toBe(true);
  });

  it("returns one prompt's template and metadata", async () => {
    const body = bodyOf(await call(C.get, ID));
    expect(body).toMatchObject({ id: ID, promptset_hash: PROMPTSET_HASH });
    expect(typeof body.template).toBe("string");
    expect(body).toHaveProperty("note");
  });

  it("renders a prompt against the fixture", async () => {
    const body = bodyOf(await call(C.rendered, "compression.input"));
    expect(body.fixture).toBe("default");
    expect(body.rendered_length).toBe(body.rendered.length);
  });

  it("reports the promptset and the service version", async () => {
    const body = bodyOf(await call(C.promptset));
    expect(body).toMatchObject({
      promptset_hash: PROMPTSET_HASH,
      unit_count: listPrompts().length,
      service: expect.any(String),
      service_version: expect.any(String),
    });
  });

  it.each([
    ["get", C.get],
    ["rendered", C.rendered],
  ])("%s answers 404 for an unknown id", async (_n, handler) => {
    const r = await call(handler, "nope");
    expect(statusOf(r)).toBe(404);
    expect(bodyOf(r).error.code).toBe("NOT_FOUND");
  });

  it.each([
    ["list", C.list],
    ["get", C.get],
    ["rendered", C.rendered],
    ["promptset", C.promptset],
  ])("%s answers 500 when the registry throws", async (_n, handler) => {
    fail.on = true;
    const r = await call(handler, ID);
    expect(statusOf(r)).toBe(500);
    expect(bodyOf(r).error.code).toBe("INTERNAL_ERROR");
  });
});
