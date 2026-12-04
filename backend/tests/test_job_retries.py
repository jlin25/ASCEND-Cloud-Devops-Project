import io
import json
import subprocess
import zipfile
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

import worker


class Query:
    """Apply the worker's conditional writes to one shared job row."""
    def __init__(self, row):
        self.row = row
        self.filters = []
        self.changes = {}

    def select(self, fields):
        return self

    def update(self, changes):
        self.changes = changes
        return self

    def eq(self, key, value):
        self.filters.append(lambda: self.row[key] == value)
        return self

    def lt(self, key, value):
        self.filters.append(lambda: self.row[key] < value)
        return self

    def or_(self, condition):
        self.filters.append(lambda: self.row["status"] in {"pending", "processing", "retrying"}
                            or (self.row["status"] == "failed" and self.row["attempt_count"] == 0))
        return self

    def execute(self):
        if not all(check() for check in self.filters):
            return SimpleNamespace(data=[])
        self.row.update(self.changes)
        return SimpleNamespace(data=[self.row.copy()])


@pytest.fixture
def job(monkeypatch):
    row = {"id": "j", "user_id": "u", "status": "pending", "attempt_count": 0}
    monkeypatch.setattr(worker, "database", SimpleNamespace(table=lambda name: Query(row)))
    monkeypatch.setattr(worker.s3, "delete_object", Mock())
    queue = Mock()
    handler = Mock(wraps=worker.handle)
    monkeypatch.setattr(worker, "queue", queue)
    monkeypatch.setattr(worker, "handle", handler)

    def deliver(attempt, task=None):
        worker.process_message({
            "Body": json.dumps({"job_id": "j", "user_id": "u", **(task or {
                "type": "extract_audio", "file_url": "uploads/u/video.mp4", "format": "mp3",
            })}),
            "ReceiptHandle": f"receipt-{attempt}",
            "Attributes": {"ApproximateReceiveCount": str(attempt)},
        }, 3)

    return row, queue, handler, deliver


def test_retry_recovers_and_ack_failure_does_not_repeat_media_work(job):
    row, queue, handler, deliver = job
    handler.side_effect = [TimeoutError(), "processed/u/result.mp3"]
    deliver(1)
    assert row["status"] == "retrying" and row["retry_at"]
    queue.extend.assert_called_once_with("receipt-1", 15)
    queue.delete.assert_not_called()
    queue.delete.side_effect = [TimeoutError(), None]
    with pytest.raises(TimeoutError):
        deliver(2)
    deliver(3)
    assert row["status"] == "done" and row["progress"] == 100
    assert row["attempt_count"] == 2 and row["retry_at"] is None
    assert handler.call_count == 2


def test_missing_audio_fails_once(job):
    row, queue, handler, deliver = job
    handler.side_effect = subprocess.CalledProcessError(
        1, "ffmpeg", stderr=b"Stream map '0:a:0' matches no streams.")
    deliver(1)
    deliver(2)
    assert row["status"] == "failed" and "no audio track" in row["error_message"]
    assert handler.call_count == 1
    queue.extend.assert_not_called()


def test_exhausted_deliveries_go_to_dead_letter_queue(job):
    row, queue, handler, deliver = job
    handler.side_effect = TimeoutError()
    for attempt in range(1, 4):
        deliver(attempt)
    assert row["status"] == "failed" and row["attempt_count"] == 3
    assert row["retry_at"] is None
    assert [call.args[1] for call in queue.extend.call_args_list] == [15, 30]
    queue.delete.assert_not_called()


def test_redelivery_after_worker_stops_and_stale_completion(job):
    row, queue, handler, deliver = job
    handler.return_value = "processed/u/result.mp3"

    def overlap(*args):
        handler.side_effect = None
        deliver(2)
        return "stale-result"

    handler.side_effect = overlap
    deliver(1)
    assert row["attempt_count"] == 2
    assert row["output_key"] == "processed/u/result.mp3"
    queue.delete.assert_called_once_with("receipt-2")
    worker.s3.delete_object.assert_called_once_with("stale-result")


def test_interrupted_bundle_produces_readable_zip_on_retry(job, monkeypatch):
    row, queue, _, deliver = job
    manifest = io.BytesIO(json.dumps({"files": ["processed/u/sample.mp3"]}).encode())
    media = SimpleNamespace(iter_chunks=lambda: iter([b"audio data"]))
    monkeypatch.setattr(worker.s3, "download_stream", Mock(side_effect=[TimeoutError(), manifest, media]))
    archives = {}

    def upload(user, name, stream, content_type, prefix):
        key = f"{prefix}/{user}/{name}"
        archives[key] = stream.read()
        return key

    monkeypatch.setattr(worker.s3, "upload_stream", upload)
    task = {"type": "bundle", "file_url": "bundles/u/manifest.json"}
    deliver(1, task)
    assert row["status"] == "retrying"
    assert not archives
    deliver(2, task)
    assert row["status"] == "done" and row["progress"] == 100
    with zipfile.ZipFile(io.BytesIO(archives[row["output_key"]])) as archive:
        assert archive.read("sample.mp3") == b"audio data"
    queue.delete.assert_called_once_with("receipt-2")
