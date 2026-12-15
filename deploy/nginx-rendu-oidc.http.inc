# Include in the HTTP dsh.stephenyang.site vhost; never redirect a code-bearing URL.
location ^~ /api/rendu/ {
    access_log /var/log/nginx/dsh-rendu.access.log dsh_rendu_safe;
    error_log /dev/null crit;
    return 400;
}
