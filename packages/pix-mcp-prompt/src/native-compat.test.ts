import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

const { packageDir, host } = vi.hoisted(() => ({
  packageDir: vi.fn(),
  host: { version: "1.0.1" },
}));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...original,
    get VERSION() {
      return host.version;
    },
    getPackageDir: packageDir.mockImplementation(original.getPackageDir),
  };
});
import { loadServers } from "./native.ts";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

test.each([
  "1.0.0",
  "1.0.2",
  "1.1.0",
  "1.2.0",
  "1.3.0",
  "1.4.0",
  "1.5.0",
  "1.5.1",
  "1.5.2",
  "1.6.0",
  "1.6.1",
  "1.7.0",
  "1.8.0",
  "1.9.0",
  "1.9.1",
  "1.10.0",
  "1.11.0",
  "1.12.0",
])("accepts verified host %s through the version gate", async (version) => {
  host.version = version;
  const directory = await mkdtemp(join(tmpdir(), "pix-native-compat-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  try {
    await expect(
      loadServers({ cwd: directory, isProjectTrusted: () => false }, []),
    ).resolves.toMatchObject({ servers: [], errors: [] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  "0.99.2",
  "1.0.1",
  "1.0.3",
  "1.1.1",
  "1.2.1",
  "1.3.1",
  "1.4.1",
  "1.5.3",
  "1.6.2",
  "1.7.1",
  "1.8.1",
  "1.9.2",
  "1.10.1",
  "1.11.1",
  "1.12.1",
])(
  "rejects unverified host %s before reading configuration or importing internals",
  async (version) => {
    host.version = version;
    await expect(
      loadServers({ cwd: "/unused", isProjectTrusted: () => false }, []),
    ).rejects.toThrow(
      `expected @earendil-works/pi-coding-agent 1.0.0 or 1.0.2 or 1.1.0 or 1.2.0 or 1.3.0 or 1.4.0 or 1.5.0 or 1.5.1 or 1.5.2 or 1.6.0 or 1.6.1 or 1.7.0 or 1.8.0 or 1.9.0 or 1.9.1 or 1.10.0 or 1.11.0 or 1.12.0, found ${version}`,
    );
    expect(packageDir).not.toHaveBeenCalled();
  },
);
