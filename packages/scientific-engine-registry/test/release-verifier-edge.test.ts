import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  fingerprintFixableVulnerability,
  summarizeGrypeScan,
  summarizeVexApplication,
} from "../src/index.js";
import {
  loadScientificEngineSnapshot,
  verifyEvidenceFiles,
  verifyPinnedSources,
  verifySboms,
  verifyVulnerabilityReport,
} from "../../../scripts/verify-scientific-engines.js";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const fixtureRoot = resolve(
  repositoryRoot,
  "node_modules/.cache/counterlab-v6.1/release-verifier-edge",
);
const fixtureNonce = `${Date.now()}-${process.pid}`;
let fixtureSequence = 0;

async function createTemporaryRoot(): Promise<string> {
  fixtureSequence += 1;
  const root = resolve(
    fixtureRoot,
    `counterlab-engine-verifier-${fixtureNonce}-${fixtureSequence}`,
  );
  await mkdir(root, { recursive: true });
  return root;
}

function createFixtureOciIdentity() {
  const config = Buffer.from(
    JSON.stringify({
      architecture: "amd64",
      os: "linux",
      config: { Labels: {} },
    }),
  );
  const imageDigest = `sha256:${createHash("sha256").update(config).digest("hex")}`;
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      config: {
        mediaType: "application/vnd.docker.container.image.v1+json",
        digest: imageDigest,
        size: config.byteLength,
      },
      layers: [],
    }),
  );
  const manifestDigest = `sha256:${createHash("sha256").update(manifest).digest("hex")}`;
  return { config, manifest, imageDigest, manifestDigest };
}

async function writeFixtureJson(
  root: string,
  relPath: string,
  value: unknown,
): Promise<string> {
  const fullPath = join(root, relPath);
  await mkdir(dirname(fullPath), { recursive: true });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(fullPath, text, "utf8");
  return createHash("sha256").update(text).digest("hex");
}

function buildFixtureGrypeScans(
  oci: ReturnType<typeof createFixtureOciIdentity>,
  scannedAt: string,
  dbBuiltAt: string,
) {
  const highMatch = {
    vulnerability: {
      id: "CVE-2026-15308",
      namespace: "nvd:cpe",
      severity: "High",
      fix: { state: "fixed", versions: ["3.15.0"] },
    },
    artifact: {
      id: "python-artifact",
      name: "python",
      version: "3.13.14",
      type: "binary",
      purl: "pkg:generic/python@3.13.14",
    },
  };
  const rawScan = {
    matches: [highMatch],
    descriptor: {
      name: "grype",
      version: "0.112.0",
      timestamp: scannedAt,
      db: {
        status: { schemaVersion: "v6.1.9", built: dbBuiltAt, valid: true },
      },
    },
    source: {
      type: "image",
      target: {
        userInput: "counterlab-runner:fixture",
        imageID: oci.imageDigest,
        manifestDigest: oci.manifestDigest,
        mediaType: "application/vnd.docker.distribution.manifest.v2+json",
        tags: ["counterlab-runner:fixture"],
        repoDigests: [`counterlab-runner@${oci.imageDigest}`],
        architecture: "amd64",
        os: "linux",
        labels: {},
        manifest: oci.manifest.toString("base64"),
        config: oci.config.toString("base64"),
      },
    },
  };
  const appliedScan = {
    ...rawScan,
    matches: [],
    ignoredMatches: [
      {
        ...highMatch,
        appliedIgnoreRules: [
          { namespace: "vex", "vex-status": "not_affected" },
        ],
      },
    ],
  };
  return { rawScan, appliedScan };
}

async function createLocalVulnerabilityFixture() {
  const root = await createTemporaryRoot();
  const localSnapshot = structuredClone(
    await loadScientificEngineSnapshot(repositoryRoot),
  );
  const oci = createFixtureOciIdentity();
  const scannerBinarySha256 = "3".repeat(64);
  const nowMs = Date.now();
  const dbBuiltAt = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
  const scannedAt = new Date(nowMs - 60 * 60 * 1000).toISOString();
  const kevDateReleased = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  const kevCheckedAt = new Date(nowMs - 45 * 60 * 1000).toISOString();
  const reviewedAt = new Date(nowMs - 30 * 60 * 1000).toISOString();
  const expiresAt = new Date(nowMs + 14 * 24 * 60 * 60 * 1000).toISOString();
  const { rawScan, appliedScan } = buildFixtureGrypeScans(
    oci,
    scannedAt,
    dbBuiltAt,
  );

  const rawSha = await writeFixtureJson(
    root,
    "docs/sbom/grype-raw.json",
    rawScan,
  );
  const appliedSha = await writeFixtureJson(
    root,
    "docs/sbom/grype-vex-applied.json",
    appliedScan,
  );
  const negativeSha = await writeFixtureJson(
    root,
    "docs/sbom/grype-vex-negative-control.json",
    rawScan,
  );
  await writeFixtureJson(root, "docs/sbom/tool-lock.json", {
    schemaVersion: "1",
    tools: [
      {
        id: "grype",
        exactVersion: "0.112.0",
        binarySha256: scannerBinarySha256,
      },
    ],
  });

  const vexSha = await writeFixtureJson(
    root,
    "scientific-engines/vex/cpython-html-parser-v1.openvex.json",
    {
      "@context": "https://openvex.dev/ns/v0.2.0",
      "@id": "https://counterlab.dev/vex/cpython-html-parser-v1",
      author: "CounterLab release engineering",
      timestamp: reviewedAt,
      version: 1,
      statements: [
        {
          vulnerability: { name: "CVE-2026-15308" },
          products: [
            {
              "@id": `pkg:oci/counterlab-runner@${oci.imageDigest}`,
              subcomponents: [{ "@id": "pkg:generic/python@3.13.14" }],
            },
          ],
          status: "not_affected",
          justification: "vulnerable_code_not_in_execute_path",
          impact_statement: "Bounded hosted paths do not import html.parser.",
        },
      ],
    },
  );

  const reachabilityPath =
    "scientific-engines/fixtures/integrity/cpython-html-parser-reachability-v2.json";
  const reachabilitySha = await writeFixtureJson(root, reachabilityPath, {
    schemaVersion: "2",
    evidenceKind: "reachability-report",
    vulnerabilityId: "CVE-2026-15308",
    imageDigest: oci.imageDigest,
    sourceCommit: localSnapshot.runtimeManifest.sourceCommit,
    sbomSha256:
      localSnapshot.runtimeManifest.sbomHashes["runner-container-sbom"]!,
    pythonVersion: "3.13.14",
    module: {
      path: "/usr/local/lib/python3.13/html/parser.py",
      sha256: "4".repeat(64),
    },
    coverage: {
      staticAstScan: "PASSED",
      importGuard: "PASSED",
      negativeControl: "PASSED",
      forbiddenModuleLoaded: false,
      hostedRunConcepts: ["class_imbalance", "entity_leakage"],
      hostedPatchConcepts: ["class_imbalance", "entity_leakage"],
      outputHashes: [
        "a".repeat(64),
        "b".repeat(64),
        "c".repeat(64),
        "d".repeat(64),
      ],
    },
    review: {
      owner: "counterlab-release-owner",
      reviewedAt,
      expiresAt,
      kevStatus: "NOT_LISTED",
      kevCheckedAt,
      kevSource:
        "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json",
      kevCatalogVersion: "2026.12.12",
      kevCatalogSha256: "5".repeat(64),
      kevCatalogCount: 1653,
      kevDateReleased,
      revalidationTriggers: [
        "image digest changes",
        "source commit changes",
        "SBOM changes",
        "entrypoint or operation coverage changes",
        "Python or vulnerable module bytes change",
      ],
    },
    status: "VERIFIED",
    limitations: ["Bounded to fixed hosted paths."],
  });

  const report = summarizeGrypeScan(rawScan, {
    environmentId: localSnapshot.runtimeManifest.environmentId,
    environmentKind: "local_candidate",
    imageDigest: oci.imageDigest,
    manifestDigest: oci.manifestDigest,
    rawScan: { evidenceId: "grype-raw-scan-v2", sha256: rawSha },
    scannerBinarySha256,
    reviewedHighExceptions: [
      {
        vulnerabilityId: "CVE-2026-15308",
        package: "python",
        version: "3.13.14",
        status: "not_affected",
        justification: "vulnerable_code_not_in_execute_path",
        kevStatus: "NOT_LISTED",
        reviewExpiresAt: expiresAt,
        vexEvidenceId: "cpython-html-parser-vex-v1",
        reachabilityEvidenceId: "cpython-html-parser-reachability-v2",
      },
    ],
    limitations: ["Bounded fixture limitations."],
  });
  const reportSha = await writeFixtureJson(
    root,
    "docs/sbom/vulnerability-report.json",
    report,
  );

  const vexApplication = summarizeVexApplication(
    rawScan,
    appliedScan,
    rawScan,
    {
      imageDigest: oci.imageDigest,
      manifestDigest: oci.manifestDigest,
      scannerBinarySha256,
      vexSha256: vexSha,
      inputs: {
        baseline: { evidenceId: "grype-raw-scan-v2", sha256: rawSha },
        applied: { evidenceId: "grype-vex-applied-v1", sha256: appliedSha },
        negativeControl: {
          evidenceId: "grype-vex-negative-v1",
          sha256: negativeSha,
        },
      },
      expectedFinding: {
        id: "CVE-2026-15308",
        namespace: "nvd:cpe",
        package: "python",
        version: "3.13.14",
        artifactType: "binary",
        purl: "pkg:generic/python@3.13.14",
        fingerprint: fingerprintFixableVulnerability({
          id: "CVE-2026-15308",
          namespace: "nvd:cpe",
          package: "python",
          version: "3.13.14",
          artifactType: "binary",
          severity: "High",
          fixedIn: ["3.15.0"],
        }),
      },
      negativeSubcomponent: "pkg:generic/python-negative-control@3.13.14",
      limitations: ["Bounded fixture limitations."],
    },
  );
  const vexApplicationSha = await writeFixtureJson(
    root,
    "docs/sbom/vex-application-report.json",
    vexApplication,
  );

  localSnapshot.runtimeManifest.container.imageDigest = oci.imageDigest;
  localSnapshot.runtimeManifest.vulnerabilityReportHash = reportSha;
  localSnapshot.runtimeManifest.vexEvidenceHash = vexSha;
  localSnapshot.runtimeManifest.reachabilityEvidenceId =
    "cpython-html-parser-reachability-v2";
  localSnapshot.runtimeManifest.reachabilityEvidenceHash = reachabilitySha;
  localSnapshot.runtimeManifest.vexApplicationEvidenceHash = vexApplicationSha;
  const setRecord = (
    id: string,
    sha256: string,
    next?: { id: string; path: string },
  ) => {
    const record = localSnapshot.evidenceCatalog.records.find(
      (candidate) => candidate.id === id,
    )!;
    if (next) {
      record.id = next.id;
      record.path = next.path;
    }
    record.sha256 = sha256;
  };
  setRecord("grype-raw-scan-v2", rawSha);
  setRecord("grype-vex-applied-v1", appliedSha);
  setRecord("grype-vex-negative-v1", negativeSha);
  setRecord("vulnerability-report-v2", reportSha);
  setRecord("cpython-html-parser-vex-v1", vexSha);
  setRecord("cpython-html-parser-reachability-v1", reachabilitySha, {
    id: "cpython-html-parser-reachability-v2",
    path: reachabilityPath,
  });
  setRecord("cpython-html-parser-vex-application-v1", vexApplicationSha);

  return { root, localSnapshot };
}

describe("scientific engine release verifier edge cases", () => {
  it("rejects evidence paths that escape the repository root", async () => {
    const snapshot = await loadScientificEngineSnapshot(repositoryRoot);
    const tampered = structuredClone(snapshot);
    tampered.evidenceCatalog.records[0]!.path = "../outside-license.txt";

    const findings = await verifyEvidenceFiles(repositoryRoot, tampered);

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "EVIDENCE_PATH_OUTSIDE_ROOT" }),
      ]),
    );
  });

  it("fails the release gate when catalog evidence is only partial", async () => {
    const snapshot = await loadScientificEngineSnapshot(repositoryRoot);
    const tampered = structuredClone(snapshot);
    tampered.evidenceCatalog.records[0]!.status = "PARTIAL";

    const findings = await verifyEvidenceFiles(repositoryRoot, tampered);

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "EVIDENCE_NOT_VERIFIED" }),
      ]),
    );
  });

  it("rejects stale source hashes nested inside internal integrity evidence", async () => {
    const snapshot = await loadScientificEngineSnapshot(repositoryRoot);
    const authorityRecord = snapshot.evidenceCatalog.records.find((candidate) =>
      candidate.id.startsWith("internal-oracle-integrity-"),
    );
    if (authorityRecord === undefined) {
      throw new Error(
        "scientific engine evidence is missing internal oracle authority",
      );
    }

    const root = await createTemporaryRoot();
    const evidencePath = join(
      root,
      "scientific-engines",
      "fixtures",
      "validation",
      `${authorityRecord.id}.json`,
    );
    const sourcePath = join(root, "services", "kernel", "oracle.py");
    await mkdir(resolve(evidencePath, ".."), { recursive: true });
    await mkdir(resolve(sourcePath, ".."), { recursive: true });
    await writeFile(sourcePath, "def verify():\n    return True\n", "utf8");
    const evidence = `${JSON.stringify(
      {
        schemaVersion: "2",
        evidenceId: authorityRecord.id,
        kind: "integrity",
        files: {
          "services/kernel/oracle.py": "0".repeat(64),
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(evidencePath, evidence, "utf8");

    const tampered = structuredClone(snapshot);
    const record = tampered.evidenceCatalog.records.find(
      (candidate) => candidate.id === authorityRecord.id,
    );
    if (record === undefined) {
      throw new Error(
        "scientific engine evidence lost internal oracle authority",
      );
    }
    record.path = relative(root, evidencePath);
    record.sha256 = createHash("sha256").update(evidence).digest("hex");

    const findings = await verifyEvidenceFiles(root, tampered);

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "INTERNAL_INTEGRITY_FILE_HASH_MISMATCH",
          path: "services/kernel/oracle.py",
        }),
      ]),
    );
  });

  it("rejects a floating container base even when the image tag is exact", async () => {
    const root = await createTemporaryRoot();
    const runnerDirectory = join(root, "services", "runner");
    await mkdir(runnerDirectory, { recursive: true });
    await writeFile(
      join(runnerDirectory, "Dockerfile"),
      "FROM python:3.12.13-slim-bookworm\n",
      "utf8",
    );

    const findings = await verifyPinnedSources(root);

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "FLOATING_CONTAINER_BASE" }),
      ]),
    );
  });

  it("rejects an SBOM component whose package version differs from the registry", async () => {
    const snapshot = await loadScientificEngineSnapshot(repositoryRoot);
    const tampered = structuredClone(snapshot);
    tampered.registry.engines[1]!.exactVersion = "2.4.5";

    const findings = await verifySboms(repositoryRoot, tampered);

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "SBOM_ENGINE_VERSION_MISMATCH" }),
      ]),
    );
  });

  it("rejects relabelling local vulnerability authority as production evidence", async () => {
    const { root, localSnapshot } = await createLocalVulnerabilityFixture();
    await expect(
      verifyVulnerabilityReport(root, localSnapshot),
    ).resolves.toEqual([]);

    const production = structuredClone(localSnapshot);
    production.runtimeManifest.environmentKind = "cloudflare_production";

    const findings = await verifyVulnerabilityReport(root, production);

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "VULNERABILITY_REPORT_RUNTIME_MISMATCH",
        }),
        expect.objectContaining({
          code: "VEX_RUNTIME_BINDING_MISMATCH",
        }),
      ]),
    );
  });
});
