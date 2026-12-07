# S3 sync worker. boto3 is the only dependency (it brings botocore,
# s3transfer and their small deps), so the image stays close to the
# python:slim base size.
FROM python:3.12-slim

WORKDIR /app
RUN pip install --no-cache-dir boto3==1.40.* prometheus-client==0.26.*

COPY sync_worker.py ./

# Unbuffered output so log lines appear in `kubectl logs` immediately.
ENV PYTHONUNBUFFERED=1

ENTRYPOINT ["python", "sync_worker.py"]
CMD ["--help"]
