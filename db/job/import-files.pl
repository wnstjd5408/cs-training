# 덤프와 대응표를 임시 스키마(cs_import)에 넣을 SQL로 바꾼다(MEG-365). db-job.sh load만 부른다.
#
#   perl import-files.pl <pg_restore가 만든 SQL> <대응표 CSV> <만들 목록 SQL> <만들 데이터 SQL> <옮기지 않는 표>...
#
# 덤프의 SQL은 실행하지 않는다. COPY 데이터와 시퀀스 값만 꺼내고, 모르는 문장이 있으면 멈춘다.
# 멈출 때는 이유 한 줄을 표준 출력으로 내고 1로 끝난다. 이유에는 개수와 정해진 문구만 넣고 값이나 줄 내용은 넣지 않는다.
use strict;
use warnings;

my ($dump, $mapping, $meta, $data, @not_moved) = @ARGV;
my %skip = map { $_ => 1 } @not_moved;

sub refuse { print "$_[0]\n"; exit 1 }

# --- 대응표 ---
open my $map, '<:raw', $mapping or refuse("대응표를 열지 못했다");
my $header = <$map> // '';
$header =~ s/\r?\n\z//;
refuse("대응표의 머리글이 old_id,new_id가 아니다") if $header ne 'old_id,new_id';
my $uuid = qr/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
my (%old, %new, @pairs);
my ($malformed, $repeated_old, $repeated_new) = (0, 0, 0);
while (<$map>) {
  s/\r?\n\z//;
  if (/\A($uuid),($uuid)\z/) {
    my ($from, $to) = (lc $1, lc $2);
    $repeated_old++ if $old{$from}++;
    $repeated_new++ if $new{$to}++;
    push @pairs, "$from\t$to\n";
  } else { $malformed++ }
}
refuse("대응표에 형식이 틀린 줄이 ${malformed}개 있다") if $malformed;
refuse("대응표에 중복된 옛 ID가 ${repeated_old}개 있다") if $repeated_old;
refuse("대응표에 중복된 새 ID가 ${repeated_new}개 있다") if $repeated_new;
refuse("대응표가 비어 있다") if !@pairs;
my $both = grep { $old{$_} } keys %new;
refuse("대응표에서 옛 ID이면서 새 ID인 값이 ${both}개 있다") if $both;

# --- 덤프 ---
open my $in, '<:raw', $dump or refuse("덤프를 열지 못했다");
open my $out, '>:raw', $data or refuse("임시 파일을 만들지 못했다");
my ($table, $utf8, %seen, @columns, @sequences);
while (<$in>) {
  if (defined $table) {
    if ($_ eq "\\.\n") { print $out $_ if !$skip{$table}; undef $table }
    elsif (!$skip{$table}) { print $out $_ }
    next;
  }
  if (/\ACOPY (\S+) \((.+)\) FROM stdin;\n\z/) {
    my ($name, $list) = ($1, $2);
    $name =~ /\Apublic\.([a-z][a-z0-9_]*)\z/ or refuse("덤프에 public 밖의 표나 쓸 수 없는 이름의 표가 있다");
    $table = $1;
    refuse("덤프에 같은 표가 두 번 있다") if $seen{$table}++;
    my @names = map { /\A"?([a-z_][a-z0-9_]*)"?\z/ ? $1 : refuse("덤프에 쓸 수 없는 이름의 열이 있다") } split /, /, $list;
    next if $skip{$table};
    push @columns, map { "$table\t$_\n" } @names;
    print $out "COPY cs_import.$table (" . join(', ', map { "\"$_\"" } @names) . ") FROM stdin;\n";
  }
  elsif (/\ASELECT pg_catalog\.setval\('public\.([a-z][a-z0-9_]*)', ([0-9]+), (true|false)\);\n\z/) { push @sequences, "$1\t$2\t$3\n" }
  elsif (/\ASET client_encoding = '(.*)';\n\z/) { $1 eq 'UTF8' or refuse("덤프의 문자 인코딩이 UTF8이 아니다"); $utf8 = 1 }
  elsif (/\A(?:--.*|SET .*;|SELECT pg_catalog\.set_config\('search_path', '', false\);|\\(?:un)?restrict [0-9A-Za-z]+)?\n\z/) { }
  else { refuse("덤프에 COPY 데이터가 아닌 문장이 있다. pg_dump -Fc --data-only --schema=public으로 만든다") }
}
refuse("덤프가 중간에 끊겼다") if defined $table;
refuse("덤프에 표가 없다") if !@columns;
refuse("덤프의 문자 인코딩을 알 수 없다") if !$utf8;
close $out or refuse("임시 파일을 쓰지 못했다");

open my $list, '>:raw', $meta or refuse("임시 파일을 만들지 못했다");
print $list "COPY cs_import._id_map (old_id, new_id) FROM stdin;\n", @pairs, "\\.\n",
  "COPY cs_import._dump_columns (table_name, column_name) FROM stdin;\n", @columns, "\\.\n",
  "COPY cs_import._dump_sequences (sequence_name, last_value, is_called) FROM stdin;\n", @sequences, "\\.\n";
close $list or refuse("임시 파일을 쓰지 못했다");
