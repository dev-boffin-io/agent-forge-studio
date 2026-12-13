PYTHON ?= python3
NPM ?= npm

.PHONY: all build worker workers worker-onedir workers-onedir check test

all: build

build:
	$(NPM) run build

worker:
	$(PYTHON) scripts/build-workers.py --onefile

workers: worker

worker-onedir:
	$(PYTHON) scripts/build-workers.py --onedir

workers-onedir: worker-onedir

check:
	$(NPM) run check

test:
	$(NPM) test
