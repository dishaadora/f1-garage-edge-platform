output "circuit" {
  description = "Circuit (workspace) this node belongs to."
  value       = terraform.workspace
}

output "instance_id" {
  description = "EC2 instance ID (used for SSM sessions)."
  value       = aws_instance.node.id
}

output "public_ip" {
  description = "Public IP of the trackside node. Changes if the instance is replaced."
  value       = aws_instance.node.public_ip
}

output "ingest_url" {
  description = "Endpoint for replay-session.py --endpoint."
  value       = "http://${aws_instance.node.public_ip}:30080/ingest"
}

output "query_url" {
  description = "Base URL of the DuckDB query API."
  value       = "http://${aws_instance.node.public_ip}:30081"
}

output "ssm_command" {
  description = "Open a shell on the node (needs the Session Manager plugin)."
  value       = "aws ssm start-session --target ${aws_instance.node.id} --region ${var.aws_region} --profile ${var.aws_profile}"
}

output "grafana_tunnel" {
  description = "Forward Grafana to http://localhost:3000 over SSM (port 30300 is NOT open in the security group)."
  value       = var.observability ? "aws ssm start-session --target ${aws_instance.node.id} --document-name AWS-StartPortForwardingSession --parameters portNumber=30300,localPortNumber=3000 --region ${var.aws_region} --profile ${var.aws_profile}" : "observability disabled"
}

output "bootstrap_log" {
  description = "Run inside the SSM session to follow the boot script."
  value       = "sudo tail -f /var/log/garage-bootstrap.log"
}
