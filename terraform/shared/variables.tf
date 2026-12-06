variable "aws_region" {
  description = "Region for the telemetry bucket. Same as the nodes, so uploads stay in-region."
  type        = string
  default     = "ap-southeast-2"
}

variable "aws_profile" {
  description = "AWS CLI profile Terraform authenticates with."
  type        = string
  default     = "garage"
}

variable "force_destroy" {
  description = "Allow `terraform destroy` to delete the bucket even if it still holds data. Leave false unless you really mean to throw the data away."
  type        = bool
  default     = false
}
