# The circuit name is NOT a variable: it is the Terraform workspace name
# (terraform.workspace). That ties "which circuit" to "which state file", so
# you can't accidentally apply Silverstone's settings onto Monza's state.

variable "aws_region" {
  description = "AWS region for the trackside node."
  type        = string
  default     = "ap-southeast-2"
}

variable "aws_profile" {
  description = "AWS CLI profile Terraform authenticates with."
  type        = string
  default     = "garage"
}

variable "allowed_cidr" {
  description = "Your public IP as a /32. Only this address can reach NodePorts 30080/30081."
  type        = string
  # No default, on purpose: you must consciously say who may connect.

  validation {
    condition     = can(cidrhost(var.allowed_cidr, 0)) && var.allowed_cidr != "0.0.0.0/0"
    error_message = "allowed_cidr must be a valid CIDR such as 203.0.113.10/32, and must not be 0.0.0.0/0."
  }
}

variable "instance_type" {
  description = "EC2 instance type. k3s + ingest + query needs about 2 GB RAM, so t3.small rather than t3.micro."
  type        = string
  default     = "t3.small"
}

variable "root_volume_gb" {
  description = "Root EBS volume size in GB (holds the OS, container images and Parquet data)."
  type        = number
  default     = 20
}

variable "vpc_cidr" {
  description = "CIDR for the per-circuit VPC. Every circuit can reuse it because each VPC is isolated."
  type        = string
  default     = "10.0.0.0/16"
}

variable "subnet_cidr" {
  description = "CIDR for the single public subnet inside the VPC."
  type        = string
  default     = "10.0.1.0/24"
}

variable "session_id" {
  description = "Helm session.id value, e.g. 2024-monza-R. Changing it changes user_data, which REPLACES the instance."
  type        = string
  default     = "default-session"

  validation {
    # Restricted charset: it is passed to `helm --set-string` and used as a directory name.
    condition     = can(regex("^[A-Za-z0-9._-]+$", var.session_id))
    error_message = "session_id may only contain letters, digits, '.', '_' and '-'."
  }
}

variable "repo_url" {
  description = "Public Git repo the node clones to get the Helm chart."
  type        = string
  default     = "https://github.com/dishaadora/f1-garage-edge-platform.git"
}

variable "repo_ref" {
  description = "Branch or tag of repo_url to deploy."
  type        = string
  default     = "main"
}

variable "image_registry" {
  description = "Registry prefix for the ingest/query images (must be public)."
  type        = string
  default     = "ghcr.io/dishaadora"
}

variable "image_tag" {
  description = "Tag for both f1-ingest and f1-query images."
  type        = string
  default     = "latest"
}

variable "helm_version" {
  description = "Helm release installed on the node (pinned for reproducible boots)."
  type        = string
  default     = "v3.16.2"
}

variable "sync_bucket" {
  description = "S3 bucket for the sync worker (output bucket_name of terraform/shared). Empty = sync disabled. bring-up.ps1 fills this in automatically."
  type        = string
  default     = ""

  validation {
    # Empty, or a valid S3 bucket name (it is also passed to helm --set-string).
    condition     = var.sync_bucket == "" || can(regex("^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", var.sync_bucket))
    error_message = "sync_bucket must be empty or a valid S3 bucket name (lowercase letters, digits, '.', '-')."
  }
}

variable "observability" {
  description = "Run Prometheus, Loki, Alloy and Grafana on the node (Stage 5). Grafana is reached through an SSM port-forward, never a public port."
  type        = bool
  default     = true
}
