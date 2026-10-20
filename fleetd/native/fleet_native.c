// fleet_native: SO_PEERCRED for fleetd's Unix socket (STEP-1-PLAN §6, option A).
// One export, peerCred(fd) -> { pid, uid, gid }; on failure it throws an Error whose `code` is
// the errno name (ENOTSOCK, EBADF, ...).
#include <errno.h>
#include <limits.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <node_api.h>

// On an N-API failure, leave a JS exception pending (a generic Error unless one already is).
static napi_value fail(napi_env env, const char *what) {
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) != napi_ok || !pending) napi_throw_error(env, NULL, what);
  return NULL;
}

#define CHECK(call) do { if ((call) != napi_ok) return fail(env, "fleet_native: " #call " failed"); } while (0)

static napi_value throw_errno(napi_env env, int err) {
  const char *name = strerrorname_np(err);
  char msg[160];
  snprintf(msg, sizeof msg, "%s: getsockopt(SO_PEERCRED): %s", name ? name : "EUNKNOWN", strerror(err));
  napi_throw_error(env, name ? name : "EUNKNOWN", msg);
  return NULL;
}

static napi_value set_int(napi_env env, napi_value obj, const char *key, int64_t v) {
  napi_value n;
  CHECK(napi_create_int64(env, v, &n));
  CHECK(napi_set_named_property(env, obj, key, n));
  return obj;
}

static napi_value peer_cred(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_valuetype type = napi_undefined;
  double v;
  CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  if (argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_number) {
    napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "peerCred(fd): fd must be a number");
    return NULL;
  }
  CHECK(napi_get_value_double(env, argv[0], &v));
  if (!isfinite(v) || floor(v) != v || v < 0 || v > INT_MAX) {
    napi_throw_range_error(env, "ERR_OUT_OF_RANGE", "peerCred(fd): fd must be an integer from 0 to INT_MAX");
    return NULL;
  }
  int fd = (int)v;
  struct ucred cred;
  socklen_t len = sizeof cred;
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0) return throw_errno(env, errno);
  napi_value obj;
  CHECK(napi_create_object(env, &obj));
  if (!set_int(env, obj, "pid", cred.pid) || !set_int(env, obj, "uid", cred.uid) || !set_int(env, obj, "gid", cred.gid))
    return NULL;
  return obj;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  CHECK(napi_create_function(env, "peerCred", NAPI_AUTO_LENGTH, peer_cred, NULL, &fn));
  CHECK(napi_set_named_property(env, exports, "peerCred", fn));
  return exports;
}
