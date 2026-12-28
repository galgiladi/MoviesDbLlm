# Local OpenSearch with the analysis plugins used by the phonetic search (pre-installed on AWS OpenSearch Service).
# Keep OPENSEARCH_VERSION in line with the production domain's engine version.
ARG OPENSEARCH_VERSION=2.19.2
FROM opensearchproject/opensearch:${OPENSEARCH_VERSION}

RUN for p in analysis-icu analysis-phonetic; do \
      if ! /usr/share/opensearch/bin/opensearch-plugin list | grep -qx "$p"; then \
        /usr/share/opensearch/bin/opensearch-plugin install --batch "$p"; \
      fi; \
    done
