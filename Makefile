PYTHON ?= python3
NPM ?= npm

.DEFAULT_GOAL := all

.PHONY: all build worker-deps worker workers worker-onedir workers-onedir check test help

help: ## Show this help
	@awk 'BEGIN {FS = ":.*##"; printf "Usage: make <target>\n\nTargets:\n"} /^[a-zA-Z0-9_-]+:.*##/ { printf "  %-18s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

all: build ## Build the studio binary (default)

build: ## Build the single-file studio binary
	$(NPM) run build

worker-deps: ## Install all Python worker dependencies
	$(PYTHON) -m pip install -r workers/requirements.txt

worker: ## Build the one-file afs-workers launcher
	$(PYTHON) scripts/build-workers.py --onefile

workers: worker ## Alias for worker

worker-onedir: ## Build the folder-based afs-workers launcher
	$(PYTHON) scripts/build-workers.py --onedir

workers-onedir: worker-onedir ## Alias for worker-onedir

check: ## Run the repository checks
	$(NPM) run check

test: ## Run the JavaScript test suite
	$(NPM) test
