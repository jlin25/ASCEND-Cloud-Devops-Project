CREATE TYPE job_status AS ENUM ('pending', 'processing', 'retrying', 'done', 'failed');

CREATE TABLE IF NOT EXISTS jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    status job_status DEFAULT 'pending',
    input_key TEXT,
    output_key TEXT,
    job_type TEXT,
    created_at TIMESTAMP DEFAULT NOW(),
    retry_count INT DEFAULT 0,
    attempt_count INT NOT NULL DEFAULT 0,
    retry_at TIMESTAMPTZ,
    error_message TEXT,
    progress INT DEFAULT 0,
    user_id UUID,
    batch_id UUID,
    batch_name TEXT
);

CREATE INDEX IF NOT EXISTS jobs_user_batch_idx ON jobs(user_id, batch_id);

CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username TEXT UNIQUE NOT NULL,
    hashed_password TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS recipes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
    description TEXT NOT NULL DEFAULT '',
    steps JSONB NOT NULL CHECK (jsonb_typeof(steps) = 'array'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS recipes_user_created_idx ON recipes(user_id, created_at);
