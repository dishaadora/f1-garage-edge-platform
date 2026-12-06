# Shared, long-lived resources used by every circuit: the telemetry bucket.
#
# This is a separate Terraform root (its own folder, its own state file in
# terraform/shared/terraform.tfstate) on purpose. Circuit nodes are created
# and destroyed every session; the bucket must outlive them, because it is
# where the data ends up. Keeping it out of the per-circuit config means
# `tear-down.ps1` can never delete the season's synced data.
terraform {
  required_version = ">= 1.5.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region  = var.aws_region
  profile = var.aws_profile

  default_tags {
    tags = {
      Project   = "f1-garage-edge"
      Circuit   = "shared"
      ManagedBy = "terraform"
    }
  }
}
