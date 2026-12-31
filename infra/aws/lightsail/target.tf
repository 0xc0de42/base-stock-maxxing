# The compute-optimized replacement for the adopted source host. Lightsail cannot change a
# running instance's bundle, so the target is a second instance. It exists only when named.
locals {
  target_count   = var.target_instance_name == null ? 0 : 1
  target_serving = var.static_ip_host == "target"

  # Lightsail runs launch scripts through /bin/sh; launch.sh.tftpl unpacks these and starts bash.
  host_files = {
    for name in [
      "setup.sh", "fusion-runtime.service", "fusion-credential.service", "fusion-credential.timer", "fusion-stage.conf", "daemon.json",
    ] :
    name => filebase64("${path.module}/host/${name}")
  }
}

resource "aws_lightsail_instance" "target" {
  count             = local.target_count
  name              = var.target_instance_name
  availability_zone = var.availability_zone
  blueprint_id      = "ubuntu_24_04"
  bundle_id         = "c_large_1_0"
  ip_address_type   = "ipv4"
  key_pair_name     = var.ssh_key_pair_name
  user_data         = templatefile("${path.module}/host/launch.sh.tftpl", { files = local.host_files })
  tags              = aws_lightsail_instance.backend.tags

  lifecycle {
    prevent_destroy = true
    # Launch-only. An edited setup script reaches a running host through the operator, never by replacement.
    ignore_changes = [user_data]
    precondition {
      condition     = var.region == "ap-northeast-1"
      error_message = "The compute-optimized staging host belongs in Tokyo (ap-northeast-1)."
    }
    precondition {
      condition     = length(var.ssh_cidrs) + length(var.ssh_cidr_list_aliases) > 0
      error_message = "Allow SSH from at least one operator /32 or lightsail-connect."
    }
    postcondition {
      condition     = self.cpu_count == 2 && self.ram_size == 4
      error_message = "The selected bundle must provide 2 vCPUs and 4 GB RAM."
    }
  }
}

# Owns the target's complete public firewall. Web ingress opens only together with the static IP.
resource "aws_lightsail_instance_public_ports" "target" {
  count         = local.target_count
  instance_name = aws_lightsail_instance.target[0].name
  port_info {
    protocol          = "tcp"
    from_port         = 22
    to_port           = 22
    cidrs             = var.ssh_cidrs
    cidr_list_aliases = var.ssh_cidr_list_aliases
  }
  dynamic "port_info" {
    for_each = local.target_serving ? [80, 443] : []
    content {
      protocol  = "tcp"
      from_port = port_info.value
      to_port   = port_info.value
      cidrs     = ["0.0.0.0/0"]
    }
  }
}
