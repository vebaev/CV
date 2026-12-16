import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const updaterUrl = new URL("../scripts/update-scopus.mjs", import.meta.url);

test("orders Scopus records by online date and retains verified dates during refresh failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cv-scopus-"));
  const output = join(directory, "public", "data", "scopus.json");

  try {
    await mkdir(join(directory, "public", "data"), { recursive: true });
    await writeFile(output, JSON.stringify({
      metrics: { hIndex: 0, citations: 0 },
      publications: [
        { doi: "10.1234/RETRY", publishedOnline: "2026-09-10" },
        { doi: "10.1234/april", publishedOnline: "2026-03-20" },
      ],
    }));

    const source = `
      const scopusEntry = (title, coverDate, doi) => ({
        "dc:title": title,
        "dc:creator": "Scopus author",
        "prism:coverDate": coverDate,
        "prism:doi": doi,
        "citedby-count": "3",
      });
      const entries = [
        scopusEntry("April article", "2026-12-01", "10.1234/april"),
        scopusEntry("Invalid date", "2026-12-01", "10.1234/invalid"),
        scopusEntry("November article", "2026-11-01", "10.1234/november"),
        scopusEntry("Cached date", "2026-10-01", "10.1234/retry"),
        scopusEntry("Year only", "2026-01-01"),
      ];
      const onlineDates = {
        "10.1234/april": [2026, 4, 14],
        "10.1234/invalid": [2026, 2, 30],
        "10.1234/november": [2026, 11, 17],
      };

      globalThis.fetch = async (input) => {
        const url = new URL(input);
        if (url.hostname === "api.elsevier.com") {
          return Response.json({ "search-results": {
            "opensearch:totalResults": String(entries.length), entry: entries,
          } });
        }
        if (url.hostname !== "api.crossref.org") throw new Error("Unexpected request");
        const doi = decodeURIComponent(url.pathname.slice("/works/".length));
        if (doi === "10.1234/retry") return new Response(null, { status: 503 });
        return Response.json({ message: {
          "published-online": { "date-parts": [onlineDates[doi]] },
          author: [{ given: "Crossref", family: "Author" }],
        } });
      };

      await import(${JSON.stringify(updaterUrl.href)});
    `;

    execFileSync(process.execPath, ["--input-type=module", "--eval", source], {
      cwd: directory,
      env: { ...process.env, ELSEVIER_API_KEY: "test-key", ELSEVIER_INST_TOKEN: "" },
      timeout: 10000,
      stdio: "pipe",
    });

    const result = JSON.parse(await readFile(output, "utf8"));
    assert.deepEqual(result.publications.map(({ title, publishedOnline }) => [title, publishedOnline]), [
      ["November article", "2026-11-17"],
      ["Cached date", "2026-09-10"],
      ["April article", "2026-04-14"],
      ["Invalid date", undefined],
      ["Year only", undefined],
    ]);
    assert.equal(result.publications[0].authors, "Crossref Author");
    assert.deepEqual(result.metrics, { hIndex: 3, citations: 15, documents: 5 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
