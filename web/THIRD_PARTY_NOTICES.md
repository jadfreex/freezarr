# Third-party notices of the image of the web

freezarr itself is GPL-3.0-only (see `LICENSE`, beside this file). Its web has no third-party dependencies.

The image starts from `oven/bun:1.5.0-alpine`, unmodified, and holds what that image holds.

## Bun 1.5.0

Bun is MIT and links JavaScriptCore (LGPL-2) and other libraries. Its license file names each one, says where the sources are and how to relink it:
<https://github.com/oven-sh/bun/blob/bun-v1.5.0/LICENSE.md>

## Alpine packages

Each link is the exact recipe the package was built from.

| Package                | Version     | License                                   | Recipe                                                                                                                |
| ---------------------- | ----------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| alpine-baselayout      | 3.7.2-r1    | GPL-2.0-only                              | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/60a7585bbab2fa0f762504eb617dbca90216e31f/main/alpine-baselayout> |
| alpine-baselayout-data | 3.7.2-r1    | GPL-2.0-only                              | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/60a7585bbab2fa0f762504eb617dbca90216e31f/main/alpine-baselayout> |
| alpine-keys            | 2.6-r0      | MIT                                       | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/b9f23becced4d7b3ccc0fa0f28530243ccd314a0/main/alpine-keys>       |
| alpine-release         | 3.24.4-r0   | MIT                                       | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/105b835acd9971b9770fb61f5a1ddcc133c180dc/main/alpine-base>       |
| apk-tools              | 3.0.9-r0    | GPL-2.0-only                              | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/13685e8f2cf1c103cbba2fb9efcfcf19f4918df0/main/apk-tools>         |
| busybox                | 1.37.0-r31  | GPL-2.0-only                              | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/c3ef5d10e6ef6528852c51f0564963e2f8c1be19/main/busybox>           |
| busybox-binsh          | 1.37.0-r31  | GPL-2.0-only                              | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/c3ef5d10e6ef6528852c51f0564963e2f8c1be19/main/busybox>           |
| ca-certificates-bundle | 20261020-r0 | MPL-2.0 AND MIT                           | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/e78f5987166c6ffbe23f6472e2e8f040298fe2da/main/ca-certificates>   |
| libapk                 | 3.0.9-r0    | GPL-2.0-only                              | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/13685e8f2cf1c103cbba2fb9efcfcf19f4918df0/main/apk-tools>         |
| libcrypto3             | 3.5.9-r0    | Apache-2.0                                | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/29b9ec24b1b5b39aeef51fa2a044210e2ec5258e/main/openssl>           |
| libgcc                 | 15.2.0-r5   | GPL-2.0-or-later AND LGPL-2.1-or-later    | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/423a8ad043d07f2c7546c8ec3e2b0384cda360ae/main/gcc>               |
| libssl3                | 3.5.9-r0    | Apache-2.0                                | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/29b9ec24b1b5b39aeef51fa2a044210e2ec5258e/main/openssl>           |
| libstdc++              | 15.2.0-r5   | GPL-2.0-or-later AND LGPL-2.1-or-later    | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/423a8ad043d07f2c7546c8ec3e2b0384cda360ae/main/gcc>               |
| musl                   | 1.2.6-r3    | MIT                                       | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/8f79d39391b46d6dbf1800fb68b8212a21d5ee2e/main/musl>              |
| musl-utils             | 1.2.6-r3    | MIT AND BSD-2-Clause AND GPL-2.0-or-later | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/8f79d39391b46d6dbf1800fb68b8212a21d5ee2e/main/musl>              |
| scanelf                | 1.3.9-r1    | GPL-2.0-only                              | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/c61801eeacb3ffcd9c2025b09e402153bb93fb39/main/pax-utils>         |
| ssl_client             | 1.37.0-r31  | GPL-2.0-only                              | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/c3ef5d10e6ef6528852c51f0564963e2f8c1be19/main/busybox>           |
| zlib                   | 1.3.2-r1    | Zlib                                      | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/0afa2da0e8c8051c6f8f64a7a388e5a259904245/main/zlib>              |

The sources of `alpine-baselayout`, `alpine-baselayout-data`, `alpine-keys` and `alpine-release` are in their recipes. Those of the other packages are in <https://distfiles.alpinelinux.org/distfiles/v3.24/>, and their patches in their recipes.
