# Include only in the HTTPS dsh.stephenyang.site vhost.
location ^~ /api/rendu/ {
    access_log /var/log/nginx/dsh-rendu.access.log dsh_rendu_safe;
    error_log /dev/null crit;
    add_header Referrer-Policy no-referrer always;
    add_header Cache-Control no-store always;
    if ($http_host !~* ^dsh\.stephenyang\.site(?::443)?$) { return 421; }

    limit_req zone=dsh_rendu_requests burst=30 nodelay;
    limit_req_status 429;
    limit_conn dsh_rendu_connections 24;
    limit_conn_status 429;
    client_max_body_size 1024k;
    client_body_timeout 5s;

    proxy_bind 127.0.0.2;
    proxy_pass http://127.0.0.1:19003;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host dsh.stephenyang.site;
    proxy_set_header Origin $http_origin;
    proxy_set_header X-Dsh-Rendu-Origin $http_origin;
    proxy_set_header X-Dsh-Rendu-Host dsh.stephenyang.site;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For "";
    proxy_set_header X-Forwarded-Host "";
    proxy_set_header X-Forwarded-Port "";
    proxy_set_header X-Forwarded-Prefix "";
    proxy_set_header Forwarded "";
    proxy_set_header X-Real-IP "";
    proxy_set_header Referer "";
    proxy_set_header Authorization "";
    proxy_connect_timeout 2s;
    proxy_send_timeout 10s;
    proxy_read_timeout 25s;
    proxy_next_upstream off;
}
