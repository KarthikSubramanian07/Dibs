# Builds the corpus extractor and runs it over the repositories used in the
# replay experiment. Everything it produces goes under /corpus at the root
# of this repository, which is ignored by git.
#
#   make test             run the extractor's tests
#   make git numpy        extract and spot-check two corpora
#   make all              git, numpy, redis and curl
#   make extract-redis    one step for one repository
#
# To copy a clone you already have instead of downloading:
#   make git SRC_git=/path/to/git

ROOT       := $(abspath $(dir $(lastword $(MAKEFILE_LIST)))/../..)
CORPUS_DIR ?= $(ROOT)/corpus
BIN        := $(CORPUS_DIR)/bin/corpus
MODULE     := $(ROOT)/experiments/replay/corpus

# Worker count is capped at 4 on purpose: each worker keeps three git
# processes alive and the machines this runs on are small.
WORKERS ?= 4
# Records to check per class of merge after an extraction.
SAMPLE ?= 20
# --keep-work keeps the trees git wrote, so auto_tree ids stay readable.
EXTRACT_FLAGS ?= --keep-work

REPOS := git numpy redis curl

SRC_git   ?= https://github.com/git/git
SRC_numpy ?= https://github.com/numpy/numpy
SRC_redis ?= https://github.com/redis/redis
SRC_curl  ?= https://github.com/curl/curl

# The revision to extract. Set these to commit ids to reproduce a published
# corpus exactly, for example: make git REV_git=<commit>
REV_git   ?= HEAD
REV_numpy ?= HEAD
REV_redis ?= HEAD
REV_curl  ?= HEAD

.PHONY: all build test clean-bin $(REPOS) $(addprefix clone-,$(REPOS)) \
        $(addprefix extract-,$(REPOS)) $(addprefix verify-,$(REPOS))
.SECONDARY:

all: $(REPOS)

build: $(BIN)

# The binary records which commit it was built from, so that every corpus
# can name the code that produced it.
REVISION := $(shell git -C $(ROOT) rev-parse HEAD)$(shell test -z "$$(GIT_OPTIONAL_LOCKS=0 git -C $(ROOT) status --porcelain -- experiments/replay)" || echo +modified)

$(BIN): $(shell find $(MODULE) -name '*.go' -o -name go.mod)
	mkdir -p $(dir $@)
	cd $(MODULE) && go build -buildvcs=false -ldflags "-X main.revision=$(REVISION)" -o $@ .

test:
	cd $(MODULE) && go vet ./... && go test -p 2 ./...

# A private bare copy. --no-hardlinks matters when the source is a local
# clone: git updates file times in the repository it merges in, and a hard
# link would carry that change back to the original.
$(CORPUS_DIR)/src/%.git:
	mkdir -p $(dir $@)
	git clone --bare --no-hardlinks $(SRC_$*) $@

# The extractor refuses to overwrite a finished corpus, so the binary is an
# order-only prerequisite: rebuilding it does not trigger a new extraction.
# An interrupted extraction leaves no merges.jsonl, and running make again
# resumes it.
$(CORPUS_DIR)/%/merges.jsonl: | $(BIN) $(CORPUS_DIR)/src/%.git
	$(BIN) extract --repo $(CORPUS_DIR)/src/$*.git --out $(CORPUS_DIR)/$* \
		--name $* --rev $(REV_$*) --workers $(WORKERS) $(EXTRACT_FLAGS)

$(addprefix clone-,$(REPOS)): clone-%: $(CORPUS_DIR)/src/%.git

$(addprefix extract-,$(REPOS)): extract-%: $(CORPUS_DIR)/%/merges.jsonl

$(addprefix verify-,$(REPOS)): verify-%: $(CORPUS_DIR)/%/merges.jsonl
	$(BIN) verify --repo $(CORPUS_DIR)/src/$*.git --corpus $< \
		--rev $(REV_$*) --workers $(WORKERS) --sample $(SAMPLE)

$(REPOS): %: verify-%

clean-bin:
	rm -f $(BIN)
