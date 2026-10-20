{
  "targets": [
    {
      "target_name": "fleet_native",
      "sources": ["native/fleet_native.c"],
      "cflags": ["-std=c11", "-Wall", "-Wextra", "-O2"],
      "libraries": ["-lm"],
      "defines": ["_GNU_SOURCE", "NAPI_VERSION=8"]
    }
  ]
}
