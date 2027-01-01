## How to build with Emscripten

Please use docker with the supplied `Dockerfile` to build for emscripten.
It takes care of a few things:
- Use a version of emscripten we know works.
- Add LibLZMA and zstd libraries under contrib ports (`os/emscripten/ports/liblzma.py` and `os/emscripten/ports/zstd.py`).

First, build the docker image by navigating in the folder this `README.md` is in, and executing:
```
  docker build -t emsdk-openttd .
```

Next, navigate back to the root folder of this project.

Now we build the host tools first:
```
  mkdir build-host
  docker run -it --rm -v $(pwd):$(pwd) -u $(id -u):$(id -g) --workdir $(pwd)/build-host emsdk-openttd cmake .. -DOPTION_TOOLS_ONLY=ON
  docker run -it --rm -v $(pwd):$(pwd) -u $(id -u):$(id -g) --workdir $(pwd)/build-host emsdk-openttd make -j$(nproc) tools
```

Finally, we build the actual game:
```
  mkdir build
  docker run -it --rm -v $(pwd):$(pwd) -u $(id -u):$(id -g) --workdir $(pwd)/build emsdk-openttd emcmake cmake .. -DHOST_BINARY_DIR=../build-host -DCMAKE_BUILD_TYPE=Release -DOPTION_USE_ASSERTS=OFF
  docker run -it --rm -v $(pwd):$(pwd) -u $(id -u):$(id -g) --workdir $(pwd)/build emsdk-openttd emmake make -j$(nproc)
```

In the `build` folder you will now see `openttd.html`.

For basic offline canvas testing only, you can serve `build/` with Python. This does not provide multiplayer or cloud saves:

```
  cd build
  python3 -m http.server
````

For the real local web flow, stage the paired web bundle and run the room service:

```sh
node tools/stage-web-bundle.mjs \
  --build-dir build \
  --out-dir /tmp/openttd-builds/local-dev \
  --build-id local-dev \
  --opengfx /path/to/opengfx-7.1.tar \
  --opensfx /path/to/opensfx-1.0.3.tar \
  --openmsx /path/to/openmsx-0.4.2.tar \
  --openmsx-tracks /path/to/openmsx-mp3-dir \
  --allow-dirty
node tools/room-service/server.mjs \
  --listen-port 8080 \
  --build-id local-dev \
  --build-dir /tmp/openttd-builds/local-dev
```

`--opengfx` is required. `--opensfx`, `--openmsx`, and `--openmsx-tracks` are optional. Pass `--openmsx` and `--openmsx-tracks` together or omit both; passing only one makes staging fail. Local multiplayer rooms also need a native Linux dedicated server build, provided with `--binary-path` and `--baseset-path`. Use `--allow-dirty` only for local development builds. See the [deployment runbook](../../docs/DEPLOYMENT.md) for paired staging and server setup.
