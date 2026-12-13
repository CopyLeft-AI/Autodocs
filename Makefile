.DEFAULT_GOAL := git-pull-main

.PHONY: git-pull-main deploy

ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))

git-pull-main:
	@set -eu; \
	branch=$$(git -C "$(ROOT)" branch --show-current); \
	if [ "$$branch" != "main" ]; then \
		echo "Abbruch: git-pull-main erfordert Branch main (aktuell: $$branch)." >&2; \
		exit 1; \
	fi; \
	if [ -n "$$(git -C "$(ROOT)" status --porcelain)" ]; then \
		echo "Abbruch: Git-Arbeitsverzeichnis enthält Änderungen." >&2; \
		exit 1; \
	fi; \
	git -C "$(ROOT)" pull --ff-only origin main

deploy:
	@$(MAKE) -C "$(ROOT)/deployment" deploy
