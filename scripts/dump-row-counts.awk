/^COPY public\./ { t = $2; sub(/^public\./, "", t); n = 0; inblk = 1; next }
inblk && $0 == "\\." { printf "%-30s %d\n", t, n; inblk = 0; next }
inblk { n++ }
# Count the rows pg_dump actually wrote for each public table, by counting the
# lines between `COPY public.<t> ... FROM stdin;` and its terminating `\.`.
#
# Why this rather than trusting the file size: a dump that was interrupted
# mid-table still looks like a dump, and its size still looks about right. The
# only honest check is to count what is in it and compare that against the
# database it came from.
#
#   awk -f scripts/dump-row-counts.awk rush-prod.sql | sort
