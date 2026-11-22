-- Accession provenance on the PACS worklist mirror.
--
-- WHY: radiology_worklist.accession_number is the DICOM-side identifier — the
-- matching engine scores it against the billed study's accession as evidence
-- that came with the pixels. The X-ray console forwards films as print jobs and
-- a printed film carries no accession (measured on production 22 Nov: 0 of the
-- last 42 DX rows had one), so the bill linker now copies the bill's accession
-- onto those rows to make them self-identifying. A copied value must never be
-- read as DICOM evidence: 50 accession points + 20 name + 10 modality is 80 and
-- GREEN is 75, so without this flag the copy would silently turn every
-- name-lane link into an auto-approved match and defeat the X-ray auto-GREEN
-- ruling. NULL means "unknown / predates provenance tracking" and is never
-- rewritten. Values are owned by
-- artifacts/api-server/src/lib/pacs/accessionProvenance.ts, and the column
-- follows the same rules as the existing study_uid_provenance one.
ALTER TABLE radiology_worklist
  ADD COLUMN IF NOT EXISTS accession_provenance TEXT;
