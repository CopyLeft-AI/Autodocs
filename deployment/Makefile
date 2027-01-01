SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help
.NOTPARALLEL:
ifneq ($(wildcard ../src/api/server.ts),)
include studio.mk
else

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
.PHONY: doctor status verify-backups smoke-test
.PHONY: disk-report
.PHONY: prepare-host-plan

guard:
	@test "$${AUTODOCS_DEPLOY_LOCK_HELD:-}" = 1 || { echo "Abbruch: Nur make deploy ist erlaubt." >&2; exit 1; }

help:
	@echo "make deploy TARGET=DEV IP=<IP> - Ziel deployen"
	@echo "make build-only TARGET=DEV IP=<IP> - Sichern und bauen, ohne Migration"
	@echo "make verify TARGET=DEV IP=<IP> - Ziel prüfen"
	@echo "make doctor TARGET=DEV IP=<IP> - Voraussetzungen prüfen"
	@echo "make status TARGET=DEV IP=<IP> - Release und Health anzeigen"
	@echo "make verify-backups TARGET=DEV IP=<IP> - Backups prüfen"
	@echo "make smoke-test TARGET=DEV IP=<IP> - API und DB prüfen"
	@echo "make disk-report TARGET=DEV IP=<IP> - Speicher untersuchen"
	@echo "make prepare-host-plan TARGET=DEV IP=<IP> - APT-Voraussetzungen simulieren"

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

$(STATE)/backups/SHA256SUMS: $(STATE)/backups/systemd-overrides.tar.gz | guard
	@$(SCRIPTS)/backup-manifest.sh "$@"

$(STATE)/staged.done: $(STATE)/backups/SHA256SUMS | guard
	@$(SCRIPTS)/stage.sh
	@touch "$@"

$(STATE)/built.done: $(STATE)/staged.done | guard
	@$(SCRIPTS)/build.sh
	@touch "$@"

$(STATE)/migration.done: $(STATE)/built.done | guard
	@$(SCRIPTS)/verify-backups.sh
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
	@$(SCRIPTS)/smoke-test.sh
	@touch "$@"

# Zusätzliche Betriebsprüfungen; keine Deployment-Mutationen.
doctor:
	@"$(SCRIPTS)/doctor.sh"

status:
	@"$(SCRIPTS)/status.sh"

verify-backups:
	@"$(SCRIPTS)/verify-backups.sh"

smoke-test:
	@"$(SCRIPTS)/smoke-test.sh"

# Lesende Speicherdiagnose ohne Loeschen oder Paketveraenderungen.
disk-report:
	@"$(SCRIPTS)/disk-report.sh"

# Ausschließlich lesende APT- und Laufzeitprüfung.
prepare-host-plan:
	@"$(SCRIPTS)/prepare-host-plan.sh"

endif
