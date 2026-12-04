#define _GNU_SOURCE
#include <fcntl.h>
#include <inttypes.h>
#include <linux/stat.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

/* Linux UAPI value; older build headers may omit it. The returned mask,
 * not the build headers or kernel version string, grants admission. */
#ifndef STATX_MNT_ID_UNIQUE
#define STATX_MNT_ID_UNIQUE 0x00004000U
#endif
#ifndef PROBE_STATX_REQUEST
#define PROBE_STATX_REQUEST STATX_MNT_ID_UNIQUE
#endif

static int valid_boot_id(const char *value) {
    for (int i = 0; i < 36; ++i) {
        const char ch = value[i];
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (ch != '-') return 0;
        } else if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) {
            return 0;
        }
    }
    return value[36] == '\n';
}

static int directory_mount(int fd, struct statx *result) {
    return syscall(SYS_statx, fd, "", AT_EMPTY_PATH | AT_STATX_DONT_SYNC,
                   STATX_TYPE | PROBE_STATX_REQUEST, result) == 0
        && (result->stx_mask & (STATX_TYPE | STATX_MNT_ID_UNIQUE))
            == (STATX_TYPE | STATX_MNT_ID_UNIQUE)
        && S_ISDIR(result->stx_mode) && result->stx_mnt_id;
}

static int valid_group(const char *name) {
    if (strlen(name) != 36) return 0;
    for (int i = 0; i < 36; ++i) {
        const char ch = name[i];
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (ch != '-') return 0;
        } else if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) {
            return 0;
        }
    }
    return 1;
}

/* fd 3: private parent, 4: library root, 5: pinned verified group. The
 * trusted caller owns the physical fence and durable recovery journal. */
static int promote(const char *name) {
    struct statx source = {0}, target = {0}, group = {0};
    if (!valid_group(name) || !directory_mount(3, &source)
        || !directory_mount(4, &target) || !directory_mount(5, &group)
        || source.stx_mnt_id != target.stx_mnt_id
        || source.stx_mnt_id != group.stx_mnt_id) return 1;
    struct stat opened, named;
    if (fstat(5, &opened) != 0 || fstatat(3, name, &named, AT_SYMLINK_NOFOLLOW) != 0
        || !S_ISDIR(named.st_mode) || opened.st_ino != named.st_ino
        || opened.st_dev != named.st_dev) return 1;

    char destination[42];
    if (snprintf(destination, sizeof destination, "book-%s", name) != 41) return 1;
    return syscall(SYS_renameat2, 3, name, 4, destination, RENAME_NOREPLACE) != 0;
}

/* fd 3 must be supplied by the trusted caller after path and mount checks. */
int main(int argc, char **argv) {
    if (argc == 3 && strcmp(argv[1], "promote-audiobook") == 0) return promote(argv[2]);
    if (argc != 1) return 1;
    struct statx result = {0};
    if (!directory_mount(3, &result)) return 1;

    char boot[38] = {0};
    const int file = open("/proc/sys/kernel/random/boot_id", O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (file < 0) return 1;
    const ssize_t length = read(file, boot, sizeof boot);
    if (close(file) != 0 || length != 37 || !valid_boot_id(boot)) return 1;
    boot[36] = '\0';
    if (printf("{\"version\":2,\"bootId\":\"%s\",\"mountUniqueId\":\"%" PRIu64 "\"}\n",
               boot, (uint64_t)result.stx_mnt_id) < 0 || fflush(stdout) != 0) return 1;
    return 0;
}
