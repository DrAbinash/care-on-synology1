/**
 * A Quick Select box must not lose its clinical identity because its wording won.
 * =================================================================================
 * The shipped factory revisions adopt a row the clinic already has under the same
 * (study_type, label) instead of duplicating it, and — because the clinic's wording
 * is sacred — they mark it customized the moment that wording differs from the
 * shipped sentence. The only statement in the whole catalogue that writes `concept`,
 * `conflict_group`, `anatomical_section` and `baseline_replaces` is gated on
 * `customized_at IS NULL`, so an adopted row never receives them, on any redeploy.
 * A box with no concept cannot own the normal it contradicts, so clicking it prints
 * "Midline shift is noted." underneath "No midline shift is seen." — a report that
 * argues with itself, in the class of sentence a radiologist signs without rereading.
 *
 * `…_quick_select_adopted_ownership_backfill.sql` fills each of those four columns
 * separately from the row's own `factory_definition` snapshot. Per column is the
 * whole design, and it is measured rather than assumed: every locked-out row in the
 * shipped chain carries a curated `anatomical_section` from
 * zzzzzzzzzzzzzzzzzzzzzzz_mri_quickselect_section_vocabulary.sql, so a rule that
 * planned only a row whose four columns were all empty repaired nothing at all. The
 * first draft of this migration did exactly that, and this suite is what caught it.
 *
 * What the migration must NOT do is equally much the contract, and is asserted here:
 * never the prose, never `properties` (an interaction contract tied to wording the
 * clinic rewrote — stamping "side" onto "Midline shift is noted." makes the desk
 * demand a side the sentence cannot carry), never `customized_at`, and never a
 * column that already holds a value.
 *
 * Asserted against a REAL database built the way the clinic builds it
 * (`db:bootstrap` → care-db-patch-v2 → migrations/*.sql), by executing this PR's own
 * migration file — not by grepping SQL text. Two things about that follow. The
 * chain already contains this file, so the catalogue arrives repaired; the suite
 * recreates the lockout inside a transaction to test the repair, and separately
 * asserts that what ships today leaves no locked-out row behind. And because this
 * table is the live catalogue rather than a new ledger, every statement runs inside
 * a transaction that is always rolled back, so the suite can run against a restored
 * production copy and prove the same things while leaving the clinic's rows
 * byte-identical.
 *
 * Postgres error codes used are identical on 16 (CI, the NAS) and 18 (this box).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";

const dbUrl = process.env.DATABASE_URL;
const MIGRATION = "zzzzzzzzzzzzzzzzzzzzzzzzzzzzz_quick_select_adopted_ownership_backfill.sql";
const migrationSql = () =>
  readFileSync(resolve(__dirname, "../../../../migrations", MIGRATION), "utf8");

/** The shipped box from the owner's report, by its stable factory identity. */
const MIDLINE_KEY = "qsf.findings.midline-shift.mr.brain";
/** Marker-scoped keys and labels so nothing here can resemble a clinic box. */
const MK = `vitest.adopted-ownership.${process.pid}`;

/**
 * A stamped row whose wording differs from the shipped sentence — which is what
 * makes rule 1 mark it customized and rule 3 skip it forever.
 */
const DECLARED = JSON.stringify({
  concept: "midline",
  conflictGroup: "midline shift",
  anatomicalSection: "",
  baselineReplaces: "No midline shift is seen.",
  properties: "side",
});

let client: Client;

beforeAll(async () => {
  client = new Client({ connectionString: dbUrl });
  await client.connect();
}, 120_000);

afterAll(async () => client.end());

/** Run the body inside a transaction that is always undone. */
async function rolledBack(body: () => Promise<void>): Promise<void> {
  await client.query("begin");
  try {
    await body();
  } finally {
    await client.query("rollback");
  }
}

/**
 * Install a row-update probe on the catalogue for the rest of the transaction.
 *
 * `updated_at = NOW()` cannot distinguish a no-op from a re-write inside one
 * transaction: `now()` is the transaction timestamp, so a migration that churned
 * every row would stamp them all with the same value the first run wrote. The
 * trigger counts the row updates the statement actually performs, which is the
 * property "a re-deploy is a no-op" is really claiming.
 */
async function installWriteProbe(): Promise<void> {
  await client.query(`
    create temp table qsf_probe (n int) on commit drop;
    create or replace function pg_temp.qsf_probe() returns trigger
    language plpgsql as $t$ begin insert into qsf_probe values (1); return new; end $t$;
    create trigger qsf_probe_trg after update on radiology_quick_findings
      for each row execute function pg_temp.qsf_probe();
  `);
}

/** Apply the migration with the write probe reset first; returns rows it wrote. */
async function applyMigration(): Promise<number> {
  await client.query("delete from qsf_probe");
  await client.query(migrationSql());
  const r = await client.query("select count(*)::int as n from qsf_probe");
  return r.rows[0]!.n as number;
}

async function row(id: number) {
  const r = await client.query(
    `select concept, conflict_group, anatomical_section, baseline_replaces,
            finding_text, impression_text, properties,
            customized_at::text as customized_at, updated_at::text as updated_at,
            sort_order, is_active, field, mnemonic, category, scope_modality,
            factory_key, factory_definition
       from radiology_quick_findings where id = $1`,
    [id],
  );
  return r.rows[0] as Record<string, unknown>;
}

/**
 * One row in the shape rule 1 ADOPT leaves behind: stamped with the shipped
 * snapshot, marked customized, and holding none of what the snapshot declares —
 * because the five-column seed that created it never had any.
 */
async function seedAdopted(
  seq: number,
  opts: {
    snapshot?: string;
    live?: Partial<Record<"concept" | "conflict_group" | "anatomical_section" | "baseline_replaces", string>>;
    customizedAt?: Date | null;
    stamped?: boolean;
  } = {},
): Promise<number> {
  const ins = await client.query(
    `insert into radiology_quick_findings (
         study_type, study_tab_id, label, field, finding_text, impression_text,
         sort_order, is_active, factory_key, factory_definition, customized_at,
         concept, conflict_group, anatomical_section, baseline_replaces, properties
       )
       values ('Vitest', NULL, $1, 'findings', $2, $3, 10, true, $4, $5, $6, $7, $8, $9, $10, '')
       returning id`,
    [
      `${MK} box ${seq}`,
      `The clinic's own sentence ${seq}.`,
      `The clinic's own impression ${seq}.`,
      opts.stamped === false ? "" : `${MK}.box.${seq}`,
      opts.snapshot ?? DECLARED,
      opts.customizedAt === undefined ? new Date(Date.UTC(2026, 10, 27, 12, 0, 0)) : opts.customizedAt,
      opts.live?.concept ?? "",
      opts.live?.conflict_group ?? "",
      opts.live?.anatomical_section ?? "",
      opts.live?.baseline_replaces ?? "",
    ],
  );
  return ins.rows[0]!.id as number;
}

/** Every stamped row whose snapshot parses, with its declaration and its live columns. */
async function stampedRows(): Promise<Array<Record<string, string>>> {
  const r = await client.query(
    `select id::text, label, concept, conflict_group, anatomical_section, baseline_replaces,
            factory_definition
       from radiology_quick_findings
      where coalesce(factory_key,'') <> ''
        and coalesce(factory_definition,'') <> ''`,
  );
  return r.rows as Array<Record<string, string>>;
}

/**
 * The columns a stamped row is locked out of: the snapshot declares a value and
 * the live column holds none. Parsed here in JavaScript rather than in SQL so the
 * check is an independent reading of the declaration, not a second copy of the
 * expression the migration uses.
 */
async function lockedOutRows(): Promise<Array<{ id: string; label: string; columns: string[] }>> {
  const out: Array<{ id: string; label: string; columns: string[] }> = [];
  for (const q of await stampedRows()) {
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(String(q.factory_definition));
    } catch {
      continue; // not a declaration the migration can honour either
    }
    if (!d || typeof d !== "object" || Array.isArray(d)) continue;
    const declared = (k: string) => String((d as Record<string, unknown>)[k] ?? "").trim();
    const columns = [
      ["concept", "concept"],
      ["conflict_group", "conflictGroup"],
      ["anatomical_section", "anatomicalSection"],
      ["baseline_replaces", "baselineReplaces"],
    ]
      .filter(([live, key]) => !String(q[live] ?? "").trim() && declared(key))
      .map(([live]) => live as string);
    if (columns.length) out.push({ id: q.id, label: q.label, columns });
  }
  return out;
}

/**
 * Recreate the lockout the shipped chain produces: strip the declared concept,
 * conflict group and baseline from every box whose snapshot states a concept, and
 * leave every other column — including a curated anatomical_section — exactly as
 * the chain left it.
 */
async function recreateLockout(): Promise<number> {
  const ids: string[] = [];
  for (const q of await stampedRows()) {
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(String(q.factory_definition));
    } catch {
      continue;
    }
    if (d && !Array.isArray(d) && String((d as any).concept ?? "").trim()) ids.push(q.id);
  }
  if (!ids.length) return 0;
  const r = await client.query(
    `update radiology_quick_findings
        set concept = '', conflict_group = '', baseline_replaces = '', customized_at = NOW()
      where id = any($1::int[])`,
    [ids],
  );
  return r.rowCount ?? 0;
}

/** Aggregate of every column the migration must never move, over the whole catalogue. */
async function untouchedFingerprint(): Promise<string | null> {
  const r = await client.query(
    `select md5(string_agg(
              id::text || chr(31) || coalesce(finding_text,'') || chr(31) || coalesce(impression_text,'')
            || chr(31) || coalesce(technique_text,'') || chr(31) || coalesce(recommendation_text,'')
            || chr(31) || coalesce(properties,'') || chr(31) || coalesce(customized_at::text,'~')
            || chr(31) || coalesce(sort_order::text,'~') || chr(31) || is_active::text
            || chr(31) || coalesce(field,'') || chr(31) || coalesce(label,'')
            || chr(31) || coalesce(mnemonic,'') || chr(31) || coalesce(category,'~')
            || chr(31) || coalesce(scope_modality,'') || chr(31) || coalesce(anatomical_section,'')
            || chr(31) || coalesce(factory_key,'') || chr(31) || coalesce(factory_definition,''),
              chr(30) order by id)) as h
       from radiology_quick_findings`,
  );
  return (r.rows[0]?.h as string | null) ?? null;
}

describe.skipIf(!dbUrl)("Quick Select adopted-row ownership back-fill", () => {
  it("restores each declared value the row is missing, and only those", async () => {
    await rolledBack(async () => {
      // The real shape: no concept, no conflict group, no baseline, and a
      // curated section the chain wrote for it — which is exactly why a row-level
      // gate would skip this box forever.
      const id = await seedAdopted(1, { live: { anatomical_section: "Ventricles & CSF Spaces" } });
      const before = await row(id);

      await client.query(migrationSql());
      const after = await row(id);

      expect(after.concept).toBe("midline");
      expect(after.conflict_group).toBe("midline shift");
      expect(after.baseline_replaces).toBe("No midline shift is seen.");
      // The snapshot declares no section for this box, so there is nothing to
      // copy — and the curated one is not the migration's to move.
      expect(after.anatomical_section).toBe("Ventricles & CSF Spaces");

      for (const col of ["finding_text", "impression_text", "properties", "customized_at",
        "sort_order", "is_active", "field", "factory_key", "factory_definition"] as const) {
        expect(after[col], `${col} is not this migration's to write`).toBe(before[col]);
      }
      // The interaction contract stays off: "side" belongs to a sentence that
      // carries {side}, and the clinic's sentence does not.
      expect(after.properties).toBe("");
    });
  });

  it("fills a hole beside a curated value without overwriting the curation", async () => {
    await rolledBack(async () => {
      // The clinic gave this box a concept of its own. The shipped concept is
      // not written over it, and the missing conflict group and baseline still
      // arrive — per column, which is the point.
      const id = await seedAdopted(2, { live: { concept: "midline.deviation" } });
      await client.query(migrationSql());
      const after = await row(id);

      expect(after.concept, "a curated concept stays curated").toBe("midline.deviation");
      expect(after.conflict_group).toBe("midline shift");
      expect(after.baseline_replaces).toBe("No midline shift is seen.");
    });
  });

  it("leaves an unstamped clinic row alone, and tolerates a snapshot that is not JSON", async () => {
    await rolledBack(async () => {
      // A box the clinic authored themselves: no factory identity, so no
      // declaration to honour and nothing to restore.
      const handMade = await seedAdopted(3, { stamped: false });
      // A stamped row whose snapshot was truncated by a half-finished revision.
      // The migration must not hard-stop the deploy over it.
      const malformed = await seedAdopted(4, { snapshot: '{"concept":"midline","conflict' });
      // A snapshot that is valid JSON but not an object.
      const notAnObject = await seedAdopted(5, { snapshot: "[1,2,3]" });
      // A snapshot whose every ownership declaration is an empty string.
      const declaresNothing = await seedAdopted(6, {
        snapshot: JSON.stringify({ concept: "", conflictGroup: "", anatomicalSection: "", baselineReplaces: "" }),
      });

      await client.query(migrationSql());

      for (const id of [handMade, malformed, notAnObject, declaresNothing]) {
        const r = await row(id);
        expect(r.concept, `id ${id}`).toBe("");
        expect(r.conflict_group, `id ${id}`).toBe("");
        expect(r.baseline_replaces, `id ${id}`).toBe("");
        expect(r.anatomical_section, `id ${id}`).toBe("");
      }
    });
  });

  it("is a no-op on a second run rather than a churn or a hard stop", async () => {
    await rolledBack(async () => {
      await installWriteProbe();
      const id = await seedAdopted(7);

      const wrote = await applyMigration();
      expect((await row(id)).concept).toBe("midline");
      expect(wrote, "the first run must write the row it repairs").toBeGreaterThan(0);

      const again = await applyMigration();
      expect(again, "a re-deploy must write no row at all").toBe(0);
      expect((await row(id)).concept).toBe("midline");
      expect(await lockedOutRows()).toHaveLength(0);
    });
  });

  it("closes the lockout the shipped chain produces, for every box it produces it on", async () => {
    await rolledBack(async () => {
      const corrupted = await recreateLockout();
      expect(corrupted, "the shipped catalogue declares a concept for at least one box")
        .toBeGreaterThan(0);
      const locked = await lockedOutRows();
      expect(locked.length).toBe(corrupted);
      expect(locked.map((l) => l.label)).toContain("Midline shift");

      const fingerprint = await untouchedFingerprint();
      await client.query(migrationSql());

      expect(await lockedOutRows(), "no stamped box is left locked out").toHaveLength(0);
      expect(await untouchedFingerprint(), "the repair moved ownership columns and nothing else")
        .toBe(fingerprint);
    });
  });

  it("repairs the box from the owner's report in its own shipped words", async () => {
    await rolledBack(async () => {
      const shipped = await client.query(
        `select id, factory_definition from radiology_quick_findings where factory_key = $1`,
        [MIDLINE_KEY],
      );
      expect(shipped.rowCount, `the shipped catalogue must carry ${MIDLINE_KEY}`).toBe(1);
      const realId = shipped.rows[0]!.id as number;

      // The literals shipped at
      // …_quick_select_factory_boxes_r011_0b39ad32ff77.sql:104, written out here
      // so the suite cannot pass by comparing the migration's output to itself.
      const snapshot = JSON.parse(String(shipped.rows[0]!.factory_definition));
      expect(snapshot.concept).toBe("midline");
      expect(snapshot.conflictGroup).toBe("midline shift");
      expect(snapshot.baselineReplaces).toBe("No midline shift is seen.");

      await recreateLockout();
      expect((await row(realId)).concept, "the real box should be locked out before the fix").toBe("");

      await client.query(migrationSql());

      const after = await row(realId);
      expect(after.concept).toBe("midline");
      expect(after.conflict_group).toBe("midline shift");
      expect(after.baseline_replaces).toBe("No midline shift is seen.");
      expect(after.anatomical_section, "the curated section is left alone").toBe("Ventricles & CSF Spaces");
    });
  });

  it("finds nothing to do on the chain as it ships today", async () => {
    await rolledBack(async () => {
      // migrations/*.sql already contains this file, so a migration-built
      // database arrives repaired. This is the assertion that a future factory
      // revision reintroducing the lockout — or a rule-1 change that reopens it —
      // is caught here rather than in a signed report.
      expect(await lockedOutRows()).toHaveLength(0);

      await installWriteProbe();
      const fingerprint = await untouchedFingerprint();
      const wrote = await applyMigration();
      expect(wrote, "the shipped chain leaves no row for this migration to write").toBe(0);
      expect(await untouchedFingerprint()).toBe(fingerprint);
    });
  });
});
