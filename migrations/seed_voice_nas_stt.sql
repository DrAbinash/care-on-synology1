-- Wire the Reporting Workspace dictation lane to the on-NAS Whisper engine.
--
-- The voice lane (useVoiceSession -> POST /api/ai/transcribe/local) reads its
-- engine address from pacs_settings (category 'voice'). Until now no engine
-- was configured, so dictation was inert. docker-compose.yml now ships a
-- `stt` service (care-stt) on the compose network; this seed points the lane
-- at it via the compose-internal DNS name, so audio stays on the NAS.
--
-- Additive and idempotent: pacs_settings.key has no unique constraint, so each
-- row is inserted only when absent (WHERE NOT EXISTS). An operator's existing
-- choice in Radiology Settings -> Voice is never overwritten, and re-running
-- this migration on every deploy is a no-op once the rows exist.

INSERT INTO pacs_settings (key, value, category)
SELECT 'voice_local_stt_url', 'http://stt:9000', 'voice'
WHERE NOT EXISTS (SELECT 1 FROM pacs_settings WHERE key = 'voice_local_stt_url');

INSERT INTO pacs_settings (key, value, category)
SELECT 'voice_local_stt_kind', 'openai', 'voice'
WHERE NOT EXISTS (SELECT 1 FROM pacs_settings WHERE key = 'voice_local_stt_kind');