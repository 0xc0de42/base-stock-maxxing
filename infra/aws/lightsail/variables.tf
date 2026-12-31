variable "aws_account_id" {
  description = "Expected AWS account; prevents provisioning in another account."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "Supply a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "AWS region with the selected Lightsail blueprint and bundle."
  type        = string
}

variable "availability_zone" {
  description = "Lightsail availability zone in the selected region."
  type        = string
  validation {
    condition     = startswith(var.availability_zone, var.region)
    error_message = "The availability zone must belong to the selected region."
  }
}

variable "environment" {
  type        = string
  description = "Separate state and instance per environment."
  default     = "stage"
  validation {
    condition     = contains(["dev", "stage", "prod"], var.environment)
    error_message = "Environment must be dev, stage, or prod."
  }
}

variable "ssh_key_pair_name" {
  description = "Existing Lightsail key pair in this region. Never supply private keys."
  type        = string
  validation {
    condition     = length(trimspace(var.ssh_key_pair_name)) > 0
    error_message = "An existing Lightsail SSH key pair name is required."
  }
}

variable "ssh_cidrs" {
  description = "Explicit operator IPv4 addresses allowed to access SSH."
  type        = set(string)
  default     = []
  validation {
    condition = alltrue([
      for cidr in var.ssh_cidrs : can(cidrnetmask(cidr)) && endswith(cidr, "/32")
    ])
    error_message = "SSH CIDRs must be operator IPv4 /32 addresses; public SSH ranges are not allowed."
  }
}

variable "ssh_cidr_list_aliases" {
  description = "Lightsail SSH aliases; only lightsail-connect (browser SSH) is allowed."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for alias in var.ssh_cidr_list_aliases : alias == "lightsail-connect"])
    error_message = "Only the lightsail-connect alias may reach SSH."
  }
}

variable "instance_name" {
  description = "Adopt an existing instance under its current name; defaults to fusion-<environment>."
  type        = string
  default     = null
}

variable "static_ip_name" {
  description = "Adopt an existing static IP under its current name; defaults to <instance>-public."
  type        = string
  default     = null
}

variable "tags" {
  description = "Instance tags. An adopted host keeps its own: the GitHub deploy role's policy matches them."
  type        = map(string)
  default     = null
}

variable "target_instance_name" {
  description = "Create the compute-optimized replacement host under this name; null keeps only the source."
  type        = string
  default     = null
  validation {
    condition     = var.target_instance_name == null || can(regex("^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,253}[a-zA-Z0-9]$", var.target_instance_name))
    error_message = "Name the target with 3-255 letters, digits, dots, dashes or underscores."
  }
  validation {
    condition     = var.target_instance_name != coalesce(var.instance_name, "fusion-${var.environment}")
    error_message = "The target needs a different name than the source host."
  }
}

variable "static_ip_host" {
  description = "Which host holds the static IP and public web ingress. Select target only after its local checks pass."
  type        = string
  default     = "source"
  validation {
    condition     = contains(["source", "target"], var.static_ip_host)
    error_message = "The static IP belongs to either source or target."
  }
  validation {
    condition     = var.static_ip_host != "target" || var.target_instance_name != null
    error_message = "Create the target host before moving the static IP to it."
  }
}
