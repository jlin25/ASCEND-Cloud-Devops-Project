import os
import json
import boto3


class JobQueue:
    def __init__(self, queue_url: str | None = None):
        self.queue_url = queue_url or os.getenv("SQS_QUEUE_URL")
        # boto3 reads AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY from the env automatically
        self.sqs = boto3.client("sqs", region_name=os.getenv("AWS_REGION", "us-east-1"))

    def send(self, body: dict) -> None:
        """Producer: put a job on the queue."""
        self.sqs.send_message(
            QueueUrl=self.queue_url,
            MessageBody=json.dumps(body),
        )

    def max_deliveries(self) -> int:
        attributes = self.sqs.get_queue_attributes(
            QueueUrl=self.queue_url, AttributeNames=["RedrivePolicy"]
        )["Attributes"]
        return int(json.loads(attributes["RedrivePolicy"])["maxReceiveCount"])

    def receive(self, max_messages: int = 10) -> list[dict]:
        """Consumer: long-poll for up to `max_messages` messages, waiting up to 20s."""
        resp = self.sqs.receive_message(
            QueueUrl=self.queue_url,
            MaxNumberOfMessages=max_messages,
            WaitTimeSeconds=20,
            AttributeNames=["ApproximateReceiveCount"],
        )
        return resp.get("Messages", [])  # empty list if nothing's there

    def delete(self, receipt_handle: str) -> None:
        """Acknowledge: remove a message AFTER it processed successfully."""
        self.sqs.delete_message(
            QueueUrl=self.queue_url,
            ReceiptHandle=receipt_handle,
        )

    def extend(self, receipt_handle: str, seconds: int) -> None:
        """Heartbeat: keep an in-flight message hidden for another `seconds`."""
        self.sqs.change_message_visibility(
            QueueUrl=self.queue_url,
            ReceiptHandle=receipt_handle,
            VisibilityTimeout=seconds,
        )
