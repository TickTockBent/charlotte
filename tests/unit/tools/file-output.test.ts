import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import {
  resolveOutputPath,
  writeOutputFile,
  writeBinaryOutputFile,
  isPathWithin,
  isRealPathWithin,
  realpathOfNearestExistingAncestor,
} from "../../../src/core/tool-helpers.js";
import type { CharlotteConfig } from "../../../src/types/config.js";
import { createDefaultConfig } from "../../../src/types/config.js";
import { parseCliArgs } from "../../../src/cli.js";

describe("file output helpers", () => {
  let tmpDir: string;
  let config: CharlotteConfig;

  beforeEach(async () => {
    // Resolve symlinks so assertions match realpath output from resolveOutputPath.
    // On macOS, /var is a symlink to /private/var — without this, paths won't match.
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "charlotte-test-")));
    config = createDefaultConfig();
    config.outputDir = tmpDir;
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe("resolveOutputPath", () => {
    it("resolves relative paths against outputDir", async () => {
      const result = await resolveOutputPath("page.json", config);
      expect(result).toBe(path.join(tmpDir, "page.json"));
    });

    it("allows absolute paths within outputDir", async () => {
      const absPath = path.join(tmpDir, "subdir", "absolute.json");
      const result = await resolveOutputPath(absPath, config);
      expect(result).toBe(absPath);
    });

    it("creates parent directories for nested relative paths", async () => {
      const result = await resolveOutputPath("sub/dir/file.json", config);
      expect(result).toBe(path.join(tmpDir, "sub", "dir", "file.json"));

      // Parent dir should exist
      const stat = await fs.stat(path.join(tmpDir, "sub", "dir"));
      expect(stat.isDirectory()).toBe(true);
    });

    it("falls back to allowedWorkspaceRoot when outputDir is not set", async () => {
      delete config.outputDir;
      config.allowedWorkspaceRoot = tmpDir;
      const result = await resolveOutputPath("file.json", config);
      expect(result).toBe(path.join(tmpDir, "file.json"));
    });

    it("rejects absolute paths outside outputDir", async () => {
      const outsidePath = path.join(os.tmpdir(), "outside-boundary", "evil.json");
      await expect(resolveOutputPath(outsidePath, config)).rejects.toThrow(
        /resolves outside the allowed directory/,
      );
    });

    it("rejects relative paths that traverse above outputDir", async () => {
      await expect(resolveOutputPath("../../etc/passwd", config)).rejects.toThrow(
        /resolves outside the allowed directory/,
      );
    });

    it("rejects symlink-based traversal", async () => {
      // Create a symlink inside outputDir that points outside
      const symlinkPath = path.join(tmpDir, "escape-link");
      await fs.symlink(os.tmpdir(), symlinkPath);

      await expect(resolveOutputPath("escape-link/evil.json", config)).rejects.toThrow(
        /resolves outside the allowed directory/,
      );
    });

    it("rejects a pre-planted leaf symlink at the output path", async () => {
      // Plant a symlink at the exact leaf path that points to a file outside the output dir.
      // This tests the leaf-symlink gap: parents are within the boundary but the leaf itself
      // is a symlink to an external target.
      const leafSymlinkPath = path.join(tmpDir, "output.json");
      const outsideTarget = path.join(os.tmpdir(), "outside-target.json");
      await fs.symlink(outsideTarget, leafSymlinkPath);

      await expect(resolveOutputPath("output.json", config)).rejects.toThrow(/symbolic link/);
    });

    describe("check before act (CLO-725)", () => {
      let outsideDir: string;

      beforeEach(async () => {
        outsideDir = await fs.realpath(
          await fs.mkdtemp(path.join(os.tmpdir(), "charlotte-outside-")),
        );
      });

      afterEach(async () => {
        await fs.rm(outsideDir, { recursive: true, force: true });
      });

      it("creates no directories outside outputDir through a symlinked parent", async () => {
        // The old code ran mkdir(dirname) BEFORE realpath, so this call created
        // outsideDir/new/nested and only then refused the write.
        await fs.symlink(outsideDir, path.join(tmpDir, "escape-link"));

        await expect(resolveOutputPath("escape-link/new/nested/evil.json", config)).rejects.toThrow(
          /resolves outside the allowed directory/,
        );

        await expect(fs.stat(path.join(outsideDir, "new"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      });

      it("refuses a path through a dangling symlink and creates nothing", async () => {
        const danglingTarget = path.join(outsideDir, "not-yet");
        await fs.symlink(danglingTarget, path.join(tmpDir, "dangling-link"));

        await expect(resolveOutputPath("dangling-link/evil.json", config)).rejects.toThrow(
          /resolves outside the allowed directory/,
        );
        await expect(fs.stat(danglingTarget)).rejects.toMatchObject({ code: "ENOENT" });
      });

      it("normalizes a non-canonical outputDir before comparing", async () => {
        // A trailing separator used to make the boundary `<dir>//`, refusing
        // every legitimate path.
        config.outputDir = tmpDir + path.sep;
        await expect(resolveOutputPath("page.json", config)).resolves.toBe(
          path.join(tmpDir, "page.json"),
        );

        config.outputDir = path.join(tmpDir, "sub", "..");
        await expect(resolveOutputPath("page.json", config)).resolves.toBe(
          path.join(tmpDir, "page.json"),
        );
      });

      it("rejects a sibling directory that shares the outputDir prefix", async () => {
        config.outputDir = path.join(tmpDir, "out");
        await expect(
          resolveOutputPath(path.join(tmpDir, "out-evil", "x.json"), config),
        ).rejects.toThrow(/resolves outside the allowed directory/);
        await expect(fs.stat(path.join(tmpDir, "out-evil"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      });

      it("still creates a not-yet-existing outputDir and nested parents", async () => {
        config.outputDir = path.join(tmpDir, "fresh", "output");
        const result = await resolveOutputPath("a/b/file.json", config);
        expect(result).toBe(path.join(tmpDir, "fresh", "output", "a", "b", "file.json"));
        expect((await fs.stat(path.dirname(result))).isDirectory()).toBe(true);
      });
    });

    it("refuses output_file in remote (HTTP) mode without touching disk (CLO-725, I8)", async () => {
      config.remoteArtifacts.enabled = true;
      await expect(resolveOutputPath("sub/page.json", config)).rejects.toThrow(
        /not available in remote \(HTTP\) mode/,
      );
      await expect(fs.stat(path.join(tmpDir, "sub"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  describe("path boundary helpers", () => {
    it("isPathWithin handles equality, children, siblings, traversal, and root", () => {
      expect(isPathWithin("/a/b", "/a/b")).toBe(true);
      expect(isPathWithin("/a/b/c", "/a/b/")).toBe(true);
      expect(isPathWithin("/a/b-c", "/a/b")).toBe(false);
      expect(isPathWithin("/a/b/../c", "/a/b")).toBe(false);
      expect(isPathWithin("/a/b/..c", "/a/b")).toBe(true);
      expect(isPathWithin("/anything", "/")).toBe(true);
    });

    it("realpathOfNearestExistingAncestor resolves the existing prefix only", async () => {
      await fs.mkdir(path.join(tmpDir, "real"));
      await fs.symlink(path.join(tmpDir, "real"), path.join(tmpDir, "alias"));
      await expect(
        realpathOfNearestExistingAncestor(path.join(tmpDir, "alias", "missing", "leaf")),
      ).resolves.toBe(path.join(tmpDir, "real", "missing", "leaf"));
      // Nothing was created along the way.
      await expect(fs.stat(path.join(tmpDir, "real", "missing"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("isRealPathWithin follows symlinks inside the boundary that stay inside it", async () => {
      await fs.mkdir(path.join(tmpDir, "real"));
      await fs.symlink(path.join(tmpDir, "real"), path.join(tmpDir, "alias"));
      await expect(isRealPathWithin(path.join(tmpDir, "alias", "x"), tmpDir)).resolves.toBe(true);
    });
  });

  describe("writeOutputFile", () => {
    it("writes text content and returns path + size", async () => {
      const filePath = path.join(tmpDir, "output.json");
      const content = JSON.stringify({ hello: "world" });

      const result = await writeOutputFile(filePath, content);
      const parsed = JSON.parse(result.content[0].text);

      expect(parsed.output_file).toBe(filePath);
      expect(parsed.size).toBe(Buffer.byteLength(content, "utf-8"));

      // Verify file on disk
      const onDisk = await fs.readFile(filePath, "utf-8");
      expect(onDisk).toBe(content);
    });
  });

  describe("writeBinaryOutputFile", () => {
    it("writes binary content and returns path + size", async () => {
      const filePath = path.join(tmpDir, "screenshot.png");
      const data = Buffer.from("fake-png-data");

      const result = await writeBinaryOutputFile(filePath, data);
      const parsed = JSON.parse(result.content[0].text);

      expect(parsed.output_file).toBe(filePath);
      expect(parsed.size).toBe(data.length);

      // Verify file on disk
      const onDisk = await fs.readFile(filePath);
      expect(onDisk.equals(data)).toBe(true);
    });
  });
});

describe("parseCliArgs --output-dir", () => {
  it("parses --output-dir with no other args", () => {
    const result = parseCliArgs(["--output-dir=/tmp/output"]);
    expect(result.outputDir).toBe("/tmp/output");
  });

  it("combines with --profile", () => {
    const result = parseCliArgs(["--profile=browse", "--output-dir=/tmp/output"]);
    expect(result.profile).toBe("browse");
    expect(result.outputDir).toBe("/tmp/output");
  });

  it("combines with --tools", () => {
    const result = parseCliArgs(["--tools=navigation", "--output-dir=/tmp/output"]);
    expect(result.toolGroups).toEqual(["navigation"]);
    expect(result.outputDir).toBe("/tmp/output");
  });

  it("returns undefined outputDir when not specified", () => {
    const result = parseCliArgs([]);
    expect(result.outputDir).toBeUndefined();
  });
});
