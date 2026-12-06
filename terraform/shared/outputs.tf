output "bucket_name" {
  description = "Telemetry bucket. bring-up.ps1 reads this and passes it to each circuit as sync_bucket."
  value       = aws_s3_bucket.telemetry.bucket
}

output "bucket_arn" {
  value = aws_s3_bucket.telemetry.arn
}
