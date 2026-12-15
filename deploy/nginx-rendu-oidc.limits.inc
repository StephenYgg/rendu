# Include once in the http context.
log_format dsh_rendu_safe '$time_iso8601 method=$request_method status=$status upstream=$upstream_status rt=$request_time';
limit_req_zone $server_name zone=dsh_rendu_requests:32k rate=30r/s;
limit_conn_zone $server_name zone=dsh_rendu_connections:32k;
