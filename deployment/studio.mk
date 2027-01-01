# The Vue build has its own schema, runtime and container lifecycle.
.PHONY: help doctor status disk-report smoke-test verify verify-backups prepare-host-plan build-only deploy
help:
	@echo 'make -C deployment doctor | status | disk-report | smoke-test | prepare-host-plan | build-only | verify-backups | deploy'
doctor status disk-report smoke-test verify verify-backups prepare-host-plan build-only deploy:
	@cd .. && bash deployment/scripts/studio.sh "$@"
