# ASCEND — Launch & Manual Test Runbook

Everything needed to stand up the infra, run the app, manually test a job, and
tear it all down. Region is **us-east-2** (pinned in `infra/terraform.tfvars`).

See `CONTEXT.md` for architecture and `PROJECT_TRACKER.md` for component status.

---

## 0. AWS credentials (do this first, every session)

Use AWS CLI v2.32.0 or newer and sign in with the account that should own this
deployment. The profile name keeps this account separate from your other AWS
profiles. Clear old credential environment variables first; they take
precedence over the profile.

```bash
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_CREDENTIAL_EXPIRATION
aws login --profile ascend-new --region us-east-2
export AWS_PROFILE=ascend-new
export AWS_REGION=us-east-2
aws sts get-caller-identity       # verify the account ID before provisioning
```

`infra/init.py` gets the selected profile's temporary credentials with
`aws configure export-credentials` and passes them to Terraform. There is no
need to manually export credentials. If this is a different AWS account, use a
separate Terraform workspace for it (see the next section) so the old
account's state is not reused. For IAM Identity Center accounts, use
`aws configure sso` and `aws sso login --profile ascend-new` instead of
`aws login`.

For direct Terraform commands from your shell, such as a read-only `plan`,
bridge the logged-in profile credentials into environment variables first.
This does not print the credentials:

```bash
eval "$(aws configure export-credentials --profile ascend-new --format env)"
aws sts get-caller-identity
```

Repeat this after logging in again or when the temporary credentials expire.

---

## 1. Provision infrastructure

For a new AWS account, initialize a separate local Terraform workspace once.
This leaves the existing account's `default` workspace and state intact:

```bash
terraform -chdir=infra init
terraform -chdir=infra workspace new ascend-new
```

On later sessions, select that workspace after logging in:

```bash
terraform -chdir=infra workspace select ascend-new
```

Run the Python provisioner from the repository root:

```bash
python3 infra/init.py
```

The script initializes Terraform, checks the selected AWS account, adopts
known resources that exist but are missing from the workspace state, reconciles
the EC2 worker's repository and branch, gathers Supabase values, then plans and
applies changes. Review Terraform's plan and approve the apply when prompted.
It then reconciles `backend/.env` in place and verifies the Supabase key. It
does not append duplicate keys. For Supabase, the script uses existing values
in `backend/.env` or prompts; you can also provide `TF_VAR_supabase_url` and
`TF_VAR_supabase_secret_key` in the shell. The secret key must be the current
`sb_secret_...` key from Supabase Dashboard → Settings → API Keys.

The worker repository and branch are read from `infra/terraform.tfvars` unless
overridden by `TF_VAR_worker_repo_url` or `TF_VAR_worker_branch`. The current
file points to this repository's `main` branch. The EC2 worker clones the
configured branch at boot, so changes must be pushed before the worker can
deploy them.

Other Python provisioner commands:

```bash
python3 infra/init.py env                   # update backend/.env from current Terraform outputs
python3 infra/init.py destroy               # destroy resources in the selected workspace/account
python3 infra/init.py destroy --keep-bucket # destroy everything except its S3 bucket
```

---

## 2. Review backend/.env

`infra/init.py` writes AWS region, queue URLs, bucket name, and the app IAM
credentials from Terraform outputs. It prompts for `SUPABASE_URL`,
`SUPABASE_SECRET_KEY`, and `SECRET_KEY` if they are missing. Create the Supabase
secret key in Dashboard → Settings → API Keys; this is the server-only
`sb_secret_...` key, not the publishable key. The script offers to generate a
random app `SECRET_KEY`, which signs this project's own login tokens and is
unrelated to Supabase. If switching AWS accounts, replace the old account's
AWS values when prompted. It checks the Supabase key using the `apikey` header.
Legacy `DB_URL` values can be migrated; the backend still reads
`DB_SERVICE_KEY` as a temporary compatibility fallback, but the provisioner
requires a current `sb_secret_...` key. Keep the old Supabase key active until
the API and worker have switched to the new key, then retire it in Supabase.

An already-running EC2 worker does not reload its SSM-backed environment when
Terraform updates the parameter. Refresh it through Session Manager before
retiring the old key:

```bash
aws ssm start-session \
  --target "$(terraform -chdir=infra output -raw worker_instance_id)" \
  --region us-east-2
```

In the session, run this as one block. Adjust `REGION` or `PREFIX` if the
deployment uses values other than `us-east-2` or `ascend`:

```bash
sudo bash
set -eu
REGION=us-east-2
PREFIX=/ascend
param() {
  aws ssm get-parameter --region "$REGION" --name "$PREFIX/$1" \
    --with-decryption --query Parameter.Value --output text
}
{
  printf 'AWS_REGION=%s\n' "$REGION"
  printf 'SQS_QUEUE_URL=%s\n' "$(param queue_url)"
  printf 'SQS_DLQ_URL=%s\n' "$(param dlq_url)"
  printf 'S3_BUCKET_NAME=%s\n' "$(param bucket_name)"
  SUPABASE_URL_VALUE="$(param db_url)"
  SUPABASE_SECRET_KEY_VALUE="$(param db_service_key)"
  printf 'SUPABASE_URL=%s\n' "$SUPABASE_URL_VALUE"
  printf 'SUPABASE_SECRET_KEY=%s\n' "$SUPABASE_SECRET_KEY_VALUE"
  printf 'DB_URL=%s\n' "$SUPABASE_URL_VALUE"
  printf 'DB_SERVICE_KEY=%s\n' "$SUPABASE_SECRET_KEY_VALUE"
} > /etc/ascend/worker.env
chmod 600 /etc/ascend/worker.env
systemctl restart ascend-worker
exit
```

Backend reads those values from `backend/.env` at startup. Restart the API and
worker after changing it.

Also ensure the Supabase schema is applied (`backend/db/schema.sql` → `jobs`, `users`).

For saved website recipes, apply `backend/db/migrations/2026-11-15_recipes.sql`
to the same Supabase database. This adds the per-user `recipes` table; it does
not change AWS resources or require a Terraform apply.

---

## 3. Run the backend + worker locally

```bash
cd backend
python3.11 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt        # needs Python >=3.10 (anyio pin)

# terminal A — API
uvicorn main:app --reload               # http://localhost:8000

# terminal B — worker (needs ffmpeg installed locally)
python worker.py                        # prints "worker started, polling for jobs..."
```

> Env vars are read at startup — after editing `.env`, RESTART both processes.

---

## 4. Manual test (send a request)

```bash
BASE=http://localhost:8000

# health
curl -s $BASE/

# register → JWT
TOKEN=$(curl -s $BASE/auth/register -H 'Content-Type: application/json' \
  -d '{"username":"test","password":"pass123"}' | jq -r .token)

# upload a file → S3 key (response field: file_key)
KEY=$(curl -s $BASE/upload -H "Authorization: Bearer $TOKEN" \
  -F file=@sample.mp4 | jq -r .file_key)

# submit a job
curl -s $BASE/tasks -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"type\":\"video_quality\",\"file_url\":\"$KEY\",\"resolution\":\"720p\"}"

# poll status
curl -s $BASE/tasks -H "Authorization: Bearer $TOKEN" | jq

# once "done": get presigned download URL
curl -s $BASE/tasks/<task_id>/result -H "Authorization: Bearer $TOKEN"
```

Expected: status goes `pending → processing → done`. Verify output resolution:

```bash
ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 output.mp4
# height should equal the requested resolution (720p → 720)
```

Needs `jq` and a real `sample.mp4`. Implemented types: `video_quality`, `trim`,
`image_resize`, `format_converter`, `extract_audio`. The API rejects
`transcode` and `transcribe` with a 400 until the worker supports them.

---

## 5. Troubleshooting

- **Job stuck at `pending`** → nothing is consuming the queue. Check the message
  is queued: `aws sqs get-queue-attributes --queue-url <url> --region us-east-2
  --attribute-names ApproximateNumberOfMessages`. If a message sits there, the
  worker isn't running or points at the wrong queue/region. Run
  `python3 infra/init.py env` from the repo root to reconcile `.env` with the
  currently selected Terraform workspace.
- **401/403 on any /tasks or /upload call** → missing/expired `Bearer` token.
- **register errors** → Supabase schema/creds wrong.
- **EC2 worker won't connect via SSM** → give it ~3 min after boot; if the
  bootstrap failed check `aws ec2 get-console-output --instance-id <id>
  --region us-east-2`. AL2023 needs Python 3.11 (the pinned deps require >=3.10).

---

## 6. Tear down

```bash
python3 infra/init.py destroy               # from the repo root
python3 infra/init.py destroy --keep-bucket # keep the S3 bucket and its files
```

Log in to the same AWS profile and select the workspace that owns the resources
before destroying them. The Python script handles credential bridging,
Terraform initialization, and cleanup of extra IAM access keys.

Confirm it's fully gone:

```bash
terraform -chdir=infra state list                      # empty in the selected workspace
aws s3 ls | grep ascend || echo "no buckets"
aws sqs list-queues --region us-east-2 --query QueueUrls --output text | grep ascend || echo "no queues"
```

`terraform destroy` also prints `Destroy complete! Resources: N destroyed.`

## Batch results

Apply `backend/db/migrations/2026-11-20_job_batches.sql` to the API's Supabase
project before running the batch-aware frontend/API. This adds `jobs.batch_id`
and `jobs.batch_name`; no EC2 worker or Terraform change is required.
A recipe run is submitted through `POST /task-batches` and appears once in the
sidebar. Open it to view all outputs and live completion counts. Refreshing the
page preserves the selected batch via its URL fragment.

### Worker retry tracking

For an existing database, stop the old workers and apply
`backend/db/migrations/001_job_retries.sql` in Supabase before starting the
updated workers. New databases can use `backend/db/schema.sql` directly.
The worker reads the queue's redrive policy on startup. Restart workers after
changing that policy. Temporary processing failures wait 15 seconds before the
first retry, doubling up to five minutes. The retry time is an estimate.
Known invalid inputs end immediately. An exhausted transient failure stays
on SQS for normal dead-letter handling. If the last delivery ends in a process
crash or a database outage before its status is saved, inspect the dead-letter
queue and reconcile the job row before replaying it.
