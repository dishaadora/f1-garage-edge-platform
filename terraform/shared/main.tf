# Bucket names are global across all AWS accounts, so the account ID is
# appended to make the name unique and predictable without a random suffix.
data "aws_caller_identity" "current" {}

locals {
  bucket_name = "f1-garage-telemetry-${data.aws_caller_identity.current.account_id}"
}

resource "aws_s3_bucket" "telemetry" {
  bucket        = local.bucket_name
  force_destroy = var.force_destroy
}

# Private, always. Nothing in this design needs public reads.
resource "aws_s3_bucket_public_access_block" "telemetry" {
  bucket                  = aws_s3_bucket.telemetry.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# Encryption at rest with S3-managed keys (SSE-S3): free. KMS keys would add
# per-request cost and key management for no benefit at this scale.
resource "aws_s3_bucket_server_side_encryption_configuration" "telemetry" {
  bucket = aws_s3_bucket.telemetry.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# Lifecycle: only clean up abandoned multipart uploads (parts of a large
# upload that never completed still cost storage and are invisible in
# listings).
#
# Deliberately NO transition to Standard-IA / Glacier: our files are small
# (KBs, one per channel every few seconds). Standard-IA bills every object
# as at least 128 KB and Intelligent-Tiering doesn't tier objects under
# 128 KB, so a transition would cost MORE, plus a per-object transition
# fee. The real fix for small files is compacting them into bigger ones
# (a later step), after which a transition rule starts to pay off.
resource "aws_s3_bucket_lifecycle_configuration" "telemetry" {
  bucket = aws_s3_bucket.telemetry.id

  rule {
    id     = "abort-incomplete-multipart"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

# Refuse any request that isn't over HTTPS, so telemetry is never sent over
# the internet in plain text, even by a misconfigured client.
resource "aws_s3_bucket_policy" "telemetry" {
  bucket = aws_s3_bucket.telemetry.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource = [
        aws_s3_bucket.telemetry.arn,
        "${aws_s3_bucket.telemetry.arn}/*",
      ]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })

  # Applying a bucket policy while the public access block is being set can
  # conflict; order them.
  depends_on = [aws_s3_bucket_public_access_block.telemetry]
}
