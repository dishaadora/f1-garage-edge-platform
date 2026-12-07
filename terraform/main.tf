locals {
  circuit = terraform.workspace
  name    = "garage-${local.circuit}"
}

# ---------------------------------------------------------------------------
# Lookups (data sources are reads, they do not count toward "13 to add")
# ---------------------------------------------------------------------------

# AWS publishes the current Amazon Linux 2023 AMI ID as a public SSM
# parameter. Reading it avoids hard-coding an AMI ID that differs per region
# and goes stale. ignore_changes on the instance stops a new AMI release from
# forcing a replacement of a running node.
data "aws_ssm_parameter" "al2023_ami" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

data "aws_availability_zones" "available" {
  state = "available"
}

# ---------------------------------------------------------------------------
# Network: one VPC per circuit (1-5)
# ---------------------------------------------------------------------------
# A dedicated VPC per circuit is the isolation boundary: destroying
# Silverstone cannot touch Monza's network. Same CIDR in every circuit is
# fine because the VPCs are never peered.

resource "aws_vpc" "this" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = { Name = "${local.name}-vpc" }

  lifecycle {
    # Guard: the "default" workspace has no circuit name, refuse to build in it.
    precondition {
      condition     = terraform.workspace != "default"
      error_message = "Select a circuit workspace first, e.g. `terraform workspace new monza`."
    }
  }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = "${local.name}-igw" }
}

# Public subnet (no NAT gateway: a NAT gateway costs ~$30+/month, while a
# public IP plus a tight security group is free-tier friendly).
resource "aws_subnet" "public" {
  vpc_id                  = aws_vpc.this.id
  cidr_block              = var.subnet_cidr
  availability_zone       = data.aws_availability_zones.available.names[0]
  map_public_ip_on_launch = true

  tags = { Name = "${local.name}-public" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }

  tags = { Name = "${local.name}-public-rt" }
}

resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}

# ---------------------------------------------------------------------------
# Firewall (6-9): only the two NodePorts, only from your IP. No port 22.
# ---------------------------------------------------------------------------
# Rules are separate resources (aws_vpc_security_group_*_rule) rather than
# inline blocks: this is the AWS provider's current recommendation, and it
# lets bring-up.ps1 update just the rule when your home IP changes.

resource "aws_security_group" "node" {
  name        = "${local.name}-node"
  description = "Trackside node: NodePorts from allowed_cidr only, no SSH"
  vpc_id      = aws_vpc.this.id

  tags = { Name = "${local.name}-node" }
}

resource "aws_vpc_security_group_ingress_rule" "ingest" {
  security_group_id = aws_security_group.node.id
  description       = "Ingest API (NodePort 30080)"
  cidr_ipv4         = var.allowed_cidr
  ip_protocol       = "tcp"
  from_port         = 30080
  to_port           = 30080
}

resource "aws_vpc_security_group_ingress_rule" "query" {
  security_group_id = aws_security_group.node.id
  description       = "Query API (NodePort 30081)"
  cidr_ipv4         = var.allowed_cidr
  ip_protocol       = "tcp"
  from_port         = 30081
  to_port           = 30081
}

# Outbound is open: the node must reach dnf repos, get.k3s.io, get.helm.sh,
# GitHub, GHCR and the SSM endpoints. Terraform deletes AWS's implicit
# allow-all egress rule on SGs it manages, so it has to be declared.
resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.node.id
  description       = "All outbound"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

# ---------------------------------------------------------------------------
# IAM for SSM Session Manager (10-12)
# ---------------------------------------------------------------------------
# Session Manager replaces SSH: no open port, no key pair to leak, and
# access is controlled by your IAM user. The instance only needs the AWS
# managed policy that lets its SSM agent register.

resource "aws_iam_role" "ssm" {
  name = "${local.name}-ssm-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "ssm_core" {
  role       = aws_iam_role.ssm.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

# S3 sync (Stage 4): only created when a bucket is given (bring-up.ps1 reads
# it from terraform/shared). Least privilege: the node may only ADD files,
# and only under its own circuit's prefix. It cannot read, list or delete
# anything, and Monza's node cannot write into circuit=silverstone/.
# (The role is named "ssm" for history; it is the node's only role.)
resource "aws_iam_role_policy" "s3_sync" {
  count = var.sync_bucket == "" ? 0 : 1

  name = "${local.name}-s3-sync"
  role = aws_iam_role.ssm.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "UploadOwnCircuitOnly"
      Effect   = "Allow"
      Action   = ["s3:PutObject", "s3:AbortMultipartUpload"]
      Resource = "arn:aws:s3:::${var.sync_bucket}/circuit=${local.circuit}/*"
    }]
  })
}

resource "aws_iam_instance_profile" "ssm" {
  name = "${local.name}-ssm-profile"
  role = aws_iam_role.ssm.name
}

# ---------------------------------------------------------------------------
# The trackside node (13)
# ---------------------------------------------------------------------------

resource "aws_instance" "node" {
  ami                    = data.aws_ssm_parameter.al2023_ami.value
  instance_type          = var.instance_type
  subnet_id              = aws_subnet.public.id
  vpc_security_group_ids = [aws_security_group.node.id]
  iam_instance_profile   = aws_iam_instance_profile.ssm.name

  user_data = templatefile("${path.module}/user_data.sh.tftpl", {
    session_id    = var.session_id
    repo_url      = var.repo_url
    repo_ref      = var.repo_ref
    ingest_image  = "${var.image_registry}/f1-ingest"
    query_image   = "${var.image_registry}/f1-query"
    sync_image    = "${var.image_registry}/f1-sync"
    image_tag     = var.image_tag
    helm_version  = var.helm_version
    sync_bucket   = var.sync_bucket
    circuit       = local.circuit
    aws_region    = var.aws_region
    observability = var.observability
  })

  # user_data only runs on first boot, so a changed script would silently do
  # nothing. Replacing the instance makes changes take effect -- at the cost
  # of wiping that node's Parquet data.
  user_data_replace_on_change = true

  # IMDSv2 only: blocks the classic SSRF-to-instance-credentials attack.
  #
  # Hop limit 2: the sync worker runs in a pod, and the extra network hop
  # from pod to node means IMDSv2's default limit of 1 would drop the token
  # reply, leaving boto3 with no credentials. 2 is AWS's documented setting
  # for containers. Tradeoff: every pod on the node can now reach the role's
  # credentials, which is acceptable on a single-purpose node running only
  # our three services.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_gb
    encrypted             = true
    delete_on_termination = true
  }

  tags = { Name = "${local.name}-node" }

  lifecycle {
    ignore_changes = [ami]
  }

  # The SSM role must be attached before boot or the agent can't register.
  # The S3 policy too, so the sync worker's first upload isn't refused.
  depends_on = [aws_iam_role_policy_attachment.ssm_core, aws_iam_role_policy.s3_sync]
}
