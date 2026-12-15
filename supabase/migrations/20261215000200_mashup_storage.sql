-- Ephemeral storage for user-supplied audio and rendered mixes.
-- Both buckets are PRIVATE: access only via short-lived signed URLs minted by
-- mashup edge functions. Objects are purged by `mashup-cleanup` (uploads ~2h,
-- renders ~24h). Nothing here is ever linked from song_dna / pair_scores.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('mashup-uploads', 'mashup-uploads', false, 104857600,
   ARRAY['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/flac', 'audio/x-flac',
         'audio/aac', 'audio/mp4', 'audio/x-m4a', 'audio/ogg', 'audio/webm']),
  ('mashup-renders', 'mashup-renders', false, 209715200,
   ARRAY['audio/mpeg', 'audio/wav', 'audio/x-wav', 'application/json'])
ON CONFLICT (id) DO NOTHING;
