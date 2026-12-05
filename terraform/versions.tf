# Pin Terraform and the AWS provider so a fresh `terraform init` months from
# now resolves the same major versions. `~> 5.0` allows 5.x bug-fix/feature
# releases but never jumps to 6.0 (which could have breaking changes).
# The exact provider build is recorded in .terraform.lock.hcl -- commit that.
terraform {
  required_version = ">= 1.5.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }

  # State is local (terraform.tfstate, git-ignored). One workspace per circuit
  # gives each circuit its own state file under terraform.tfstate.d/<circuit>/.
  # A remote S3 backend would be the next step for a team; for a solo
  # portfolio project local state avoids a chicken-and-egg bootstrap bucket.
}

provider "aws" {
  region  = var.aws_region
  profile = var.aws_profile

  # Every resource gets these tags automatically, which makes the
  # "is anything still running?" check after tear-down a single filter.
  default_tags {
    tags = {
      Project   = "f1-garage-edge"
      Circuit   = terraform.workspace
      ManagedBy = "terraform"
    }
  }
}
