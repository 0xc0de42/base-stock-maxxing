mock_provider "aws" {
  mock_resource "aws_lightsail_instance" {
    defaults = {
      cpu_count = 2
      ram_size  = 4
    }
  }
}

variables {
  aws_account_id        = "123456789012"
  region                = "ap-northeast-1"
  availability_zone     = "ap-northeast-1a"
  ssh_key_pair_name     = "test-only"
  instance_name         = "fusion-staging-tokyo"
  static_ip_name        = "fusion-staging-tokyo-ip"
  ssh_cidr_list_aliases = ["lightsail-connect"]
  tags                  = { Project = "Fusion", Environment = "staging", ManagedBy = "terraform" }
}

run "source_only_by_default" {
  command = plan
  assert {
    condition     = length(aws_lightsail_instance.target) == 0 && length(aws_lightsail_instance_public_ports.target) == 0 && output.target == null
    error_message = "No replacement host may appear unless it is named."
  }
  assert {
    condition     = aws_lightsail_static_ip_attachment.backend.instance_name == "fusion-staging-tokyo" && output.backend.instance_name == "fusion-staging-tokyo"
    error_message = "The adopted source keeps the static IP by default."
  }
}

run "target_beside_source" {
  command = plan
  variables { target_instance_name = "fusion-staging-tokyo-c1" }
  assert {
    condition     = aws_lightsail_instance.target[0].bundle_id == "c_large_1_0" && aws_lightsail_instance.target[0].blueprint_id == "ubuntu_24_04"
    error_message = "The target uses the reviewed compute-optimized Linux bundle."
  }
  assert {
    condition     = aws_lightsail_instance.target[0].availability_zone == "ap-northeast-1a" && aws_lightsail_instance.target[0].tags == aws_lightsail_instance.backend.tags
    error_message = "The target runs in the Tokyo zone and carries the tags the deploy policy matches."
  }
  assert {
    condition     = aws_lightsail_instance.backend.name == "fusion-staging-tokyo" && aws_lightsail_instance.backend.bundle_id == "medium_3_0" && aws_lightsail_instance.backend.user_data == null
    error_message = "Creating the target must not touch the source."
  }
  assert {
    condition     = aws_lightsail_static_ip.backend.name == "fusion-staging-tokyo-ip" && aws_lightsail_static_ip_attachment.backend.instance_name == "fusion-staging-tokyo"
    error_message = "Creating the target must not move the static IP."
  }
  assert {
    condition     = toset([for rule in aws_lightsail_instance_public_ports.target[0].port_info : rule.from_port]) == toset([22])
    error_message = "A rehearsal host exposes only restricted SSH."
  }
  assert {
    condition     = toset([for rule in aws_lightsail_instance_public_ports.backend.port_info : rule.from_port]) == toset([22, 80, 443])
    error_message = "The source keeps serving during the rehearsal."
  }
}

run "launch_script" {
  command = plan
  variables { target_instance_name = "fusion-staging-tokyo-c1" }
  assert {
    condition     = startswith(aws_lightsail_instance.target[0].user_data, "#!/bin/sh\n") && length(aws_lightsail_instance.target[0].user_data) < 16384
    error_message = "Launch data must be a shell script within the 16 KB user data limit."
  }
  assert {
    condition = alltrue([
      for name in ["setup.sh", "daemon.json", "fusion-stage.conf", "fusion-runtime.service", "fusion-credential.service", "fusion-credential.timer"] :
      strcontains(aws_lightsail_instance.target[0].user_data, "printf '%s' '${filebase64("${path.module}/host/${name}")}' | base64 -d > \"$host_files/${name}\"\n")
    ])
    error_message = "Launch data must unpack exactly the committed host files."
  }
}

run "move_static_ip" {
  command = plan
  variables {
    target_instance_name = "fusion-staging-tokyo-c1"
    static_ip_host       = "target"
  }
  assert {
    condition     = aws_lightsail_static_ip_attachment.backend.instance_name == "fusion-staging-tokyo-c1" && aws_lightsail_static_ip.backend.name == "fusion-staging-tokyo-ip"
    error_message = "The switch moves the existing static IP."
  }
  assert {
    condition     = toset([for rule in aws_lightsail_instance_public_ports.target[0].port_info : rule.from_port]) == toset([22, 80, 443])
    error_message = "Caddy's public ports open with the static IP."
  }
  assert {
    condition     = output.backend.instance_name == "fusion-staging-tokyo-c1" && output.backend.bundle_id == "c_large_1_0" && output.target.serving
    error_message = "Deployment outputs follow the static IP."
  }
  assert {
    condition     = aws_lightsail_instance.backend.name == "fusion-staging-tokyo" && aws_lightsail_instance.backend.bundle_id == "medium_3_0"
    error_message = "The source remains until it is retired separately."
  }
}

run "reject_switch_without_target" {
  command = plan
  variables { static_ip_host = "target" }
  expect_failures = [var.static_ip_host]
}

run "reject_unknown_static_ip_host" {
  command = plan
  variables { static_ip_host = "backend" }
  expect_failures = [var.static_ip_host]
}

run "reject_source_name" {
  command = plan
  variables { target_instance_name = "fusion-staging-tokyo" }
  expect_failures = [var.target_instance_name]
}

run "reject_target_outside_tokyo" {
  command = plan
  variables {
    target_instance_name = "fusion-staging-frankfurt"
    region               = "eu-central-1"
    availability_zone    = "eu-central-1a"
  }
  expect_failures = [aws_lightsail_instance.target]
}
