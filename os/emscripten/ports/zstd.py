import os
import logging

VERSION = '1.5.7'
HASH = 'b4de208f179b68d4c6454139ca60d66ed3ef3893a560d6159a056640f83d3ee67cdf6ffb88971cdba35449dba4b597eaa8b4ae908127ef7fd58c89f40bf9a705'

URL = 'https://github.com/facebook/zstd'
DESCRIPTION = 'Zstandard (zstd) is a fast lossless compression algorithm.'
LICENSE = 'BSD-3-Clause'


def get(ports, settings, shared):
  ports.fetch_project('contrib.zstd', f'https://github.com/facebook/zstd/releases/download/v{VERSION}/zstd-{VERSION}.tar.gz', sha512hash=HASH)

  def create(final):
    logging.info('building port: contrib.zstd')

    ports.clear_project_build('contrib.zstd')

    source_path = os.path.join(ports.get_dir(), 'contrib.zstd', f'zstd-{VERSION}', 'lib')
    ports.install_headers(source_path, pattern='zstd.h')
    ports.install_headers(source_path, pattern='zstd_errors.h')

    # ZSTD_MULTITHREAD is intentionally omitted rather than set to 0 because
    # zstd guards threading code with `#ifdef ZSTD_MULTITHREAD`.
    # With Clang/Emscripten (`__GNUC__ >= 4`), ZSTDLIB_VISIBLE expands to
    # `__attribute__((visibility("default")))`, so public ZSTDLIB_API symbols
    # remain exported while internal helpers stay hidden.
    build_flags = [
      '-DZSTD_DISABLE_ASM=1',
      '-DZSTD_LEGACY_SUPPORT=0',
      '-fvisibility=hidden',
    ]
    exclude_dirs = ['deprecated', 'dictBuilder', 'legacy', 'dll']
    include_dirs = [source_path, os.path.join(source_path, 'common')]

    ports.build_port(source_path, final, 'contrib.zstd', flags=build_flags, exclude_dirs=exclude_dirs, includes=include_dirs)

  return [shared.cache.get_lib('libzstd.a', create, what='port')]


def clear(ports, settings, shared):
  shared.cache.erase_lib('libzstd.a')


def process_args(ports):
  return []
