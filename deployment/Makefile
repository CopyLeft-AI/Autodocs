SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help
.NOTPARALLEL:

ROOT := $(abspath $(CURDIR)/..)
SCRIPTS := $(CURDIR)/scripts
COMMIT := $(shell git -C "$(ROOT)" rev-parse HEAD)
STATE := /home/demo/.local/state/autodocs-deployment/$(TARGET)/$(COMMIT)

export AUTODOCS_TARGET := $(TARGET)
export AUTODOCS_IP := $(IP)
export AUTODOCS_REPO_ROOT := $(ROOT)
export AUTODOCS_RELEASE := $(COMMIT)
export AUTODOCS_STATE_DIR := $(STATE)

.PHONY: help deploy build-only verify guard

guard:
	@test "$${AUTODOCS_DEPLOY_LOCK_HELD:-}" = 1 || { echo "Abbruch: Nur make deploy ist erlaubt." >&2; exit 1; }

help:
	@echo "make deploy TARGET=DEV IP=<IP> - Ziel deployen"
	@echo "make build-only TARGET=DEV IP=<IP> - Sichern und bauen, ohne Migration"
	@echo "make verify TARGET=DEV IP=<IP> - Ziel prüfen"
	@echo "State: $(STATE)"

deploy:
	@"$(SCRIPTS)/local-lock.sh" "$(SCRIPTS)/locked-deploy.sh"

build-only:
	@"$(SCRIPTS)/local-lock.sh" "$(SCRIPTS)/locked-deploy.sh" --build-only

verify:
	@$(SCRIPTS)/verify.sh

$(STATE)/preflight.done: | guard
	@mkdir -p "$(@D)"
	@$(SCRIPTS)/preflight.sh
	@touch "$@"

$(STATE)/source.tar.gz: $(STATE)/preflight.done | guard
	@$(SCRIPTS)/archive.sh "$@"

$(STATE)/backups/autodocs.dump: $(STATE)/source.tar.gz | guard
	@mkdir -p "$(@D)"
	@$(SCRIPTS)/backup.sh database "$@"

$(STATE)/backups/autodocs-data.tar.gz: $(STATE)/backups/autodocs.dump | guard
	@$(SCRIPTS)/backup.sh data "$@"

$(STATE)/backups/systemd-overrides.tar.gz: $(STATE)/backups/autodocs-data.tar.gz | guard
	@$(SCRIPTS)/backup.sh systemd "$@"

$(STATE)/staged.done: $(STATE)/backups/systemd-overrides.tar.gz | guard
	@$(SCRIPTS)/stage.sh
	@touch "$@"

$(STATE)/built.done: $(STATE)/staged.done | guard
	@$(SCRIPTS)/build.sh
	@touch "$@"

$(STATE)/migration.done: $(STATE)/built.done | guard
	@$(SCRIPTS)/migrate.sh
	@touch "$@"

$(STATE)/ml-healthy.done: $(STATE)/migration.done | guard
	@$(SCRIPTS)/activate.sh ml
	@touch "$@"

$(STATE)/web-healthy.done: $(STATE)/ml-healthy.done | guard
	@$(SCRIPTS)/activate.sh web
	@touch "$@"

$(STATE)/deployed.done: $(STATE)/web-healthy.done | guard
	@$(SCRIPTS)/verify.sh --expected-release
	@touch "$@"
