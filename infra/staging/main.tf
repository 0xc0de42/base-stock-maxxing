locals {
  name = "fusion-staging-tokyo"
  tags = {
    Project     = "Fusion"
    Environment = "staging"
    ManagedBy   = "terraform"
  }
}

resource "aws_lightsail_instance" "staging" {
  name              = local.name
  availability_zone = "ap-northeast-1a"
  blueprint_id      = "ubuntu_24_04"
  bundle_id         = "medium_3_0"
  ip_address_type   = "ipv4"
  key_pair_name     = "LightsailDefaultKeyPair"
  user_data         = "bash -c 'printf %s ${base64encode(file("${path.module}/bootstrap.sh"))} | base64 -d | bash'"
  tags              = local.tags

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [user_data]
  }
}

resource "aws_lightsail_static_ip" "staging" {
  name = "${local.name}-ip"
}

resource "aws_lightsail_static_ip_attachment" "staging" {
  static_ip_name = aws_lightsail_static_ip.staging.name
  instance_name  = aws_lightsail_instance.staging.name
}

# Initial administration: only browser SSH. No RPC or backend on public internet.
resource "aws_lightsail_instance_public_ports" "staging" {
  instance_name = aws_lightsail_instance.staging.name
  port_info {
    protocol          = "tcp"
    from_port         = 22
    to_port           = 22
    cidr_list_aliases = ["lightsail-connect"]
  }
}
