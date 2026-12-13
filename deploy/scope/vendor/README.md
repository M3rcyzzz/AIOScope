The offline zipapp includes the unmodified Python files from the
[official Eclipse Paho MQTT 2.2.0 wheel](https://pypi.org/project/paho-mqtt/2.2.0/#files)
under the Eclipse Distribution License 1.0 (BSD-3-Clause).
The upstream distribution includes the license and attribution in its
`.dist-info/licenses/` directory. The Ubuntu kit also includes a separate
copy under `licenses/paho-mqtt/`.

SHA-256 of `paho_mqtt-2.2.0-py3-none-any.whl` is
`3243630f7c2b05f71d1de8c6f59865eb04d3a59ae8c866e92377faed6753db4d`.
The [h11 0.16.0 wheel](https://pypi.org/project/h11/0.16.0/#files)
contains the HTTP/1.1 state machine used by the field listener.
Its MIT license is included in the zipapp and copied to `licenses/h11/`.
SHA-256 of `h11-0.16.0-py3-none-any.whl` is
`63cf8bbe7522de3bf65932fda1d9c2772064ffb3dae62d55932da54b31cb6c86`.

The build verifies both digests before extracting the modules.
