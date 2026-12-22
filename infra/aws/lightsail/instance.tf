locals {
  name           = coalesce(var.instance_name, "fusion-${var.environment}")
  static_ip_name = coalesce(var.static_ip_name, "${local.name}-public")
}

resource "aws_lightsail_instance" "backend" {
  name              = local.name
  availability_zone = var.availability_zone
  blueprint_id      = "ubuntu_24_04"
  bundle_id         = "medium_3_0"
  ip_address_type   = "ipv4"
  key_pair_name     = var.ssh_key_pair_name
  tags = coalesce(var.tags, {
    Project     = "base-stock-maxxing"
    Environment = var.environment
    ManagedBy   = "terraform"
  })

  lifecycle {
    prevent_destroy = true
    # Launch-only; Lightsail does not return it, so an adopted host must not diff on it.
    ignore_changes = [user_data]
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
