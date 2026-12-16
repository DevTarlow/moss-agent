use chrono::{DateTime, Local};

pub fn describe_local_time() -> String {
    let now: DateTime<Local> = Local::now();
    let date = now.format("%A, %B %-d, %Y").to_string();
    let time = now.format("%-I:%M %p").to_string();
    let tz = now.format("%Z").to_string();
    let offset_secs = now.offset().local_minus_utc();
    let sign = if offset_secs >= 0 { '+' } else { '-' };
    let abs = offset_secs.abs();
    let hours = abs / 3600;
    let mins = (abs % 3600) / 60;
    format!("It is {date} at {time} {tz} (UTC{sign}{hours:02}:{mins:02}).")
}
