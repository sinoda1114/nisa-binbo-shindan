import { afterEach, beforeEach, expect, vi } from "vitest";
import { realNetwork, stubTokenExchange } from "./vertex";

vi.mock("@vercel/oidc", async () => {
  const { TEST_OIDC_TOKEN } = await import("./vertex");
  return { getVercelOidcToken: vi.fn(async () => TEST_OIDC_TOKEN) };
});

vi.mock("google-auth-library", async () => {
  const { fakeExternalAccountClient } = await import("./vertex");
  return { ExternalAccountClient: { fromJSON: vi.fn(fakeExternalAccountClient) } };
});

beforeEach(() => {
  stubTokenExchange();
  realNetwork.mockClear();
  vi.stubGlobal("fetch", realNetwork);
});

afterEach(() => {
  expect(realNetwork).not.toHaveBeenCalled();
});
