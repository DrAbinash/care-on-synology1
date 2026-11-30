/**
 * Phase 4: composition root is thin — source-grep contracts must scan
 * pages/RadiologyReportingWorkspace.tsx + hooks/radiology-workspace/* +
 * components/radiology/workspace/*.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ERP_SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

const readChunk = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

export function readModularWorkspaceSrc(erpSrc: string = ERP_SRC): string {
  const chunks = [readChunk(join(erpSrc, "pages/RadiologyReportingWorkspace.tsx"))];
  for (const dir of ["hooks/radiology-workspace", "components/radiology/workspace"]) {
    for (const name of readdirSync(join(erpSrc, dir))) {
      if (name.endsWith(".ts") || name.endsWith(".tsx")) {
        chunks.push(readChunk(join(erpSrc, dir, name)));
      }
    }
  }
  return chunks.join("\n");
}

export { ERP_SRC };
