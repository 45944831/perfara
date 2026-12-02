import logging
import os
from logging.handlers import RotatingFileHandler


def setup_logging(base_dir: str) -> str:
    """
    Initialize rotating file logging under logs/app.log.
    Returns the log file path.

    P2-2: 若 base_dir 不可写（只读安装位置），退回控制台日志而不是抛异常；
    此时返回空字符串表示没有文件日志。
    """
    console_handler = logging.StreamHandler()
    console_handler.setLevel(logging.INFO)
    console_handler.setFormatter(
        logging.Formatter("%(asctime)s | %(levelname)s | %(name)s | %(message)s")
    )

    log_path = ""
    file_handler = None
    try:
        logs_dir = os.path.abspath(os.path.join(base_dir, "logs"))
        os.makedirs(logs_dir, exist_ok=True)
        candidate = os.path.join(logs_dir, "app.log")
        file_handler = RotatingFileHandler(
            candidate, maxBytes=5 * 1024 * 1024, backupCount=3, encoding="utf-8"
        )
        log_path = candidate
    except Exception:
        file_handler = None

    level = logging.INFO
    fmt = "%(asctime)s | %(levelname)s | %(name)s | %(message)s"

    root = logging.getLogger()
    root.setLevel(level)

    # Avoid duplicate handlers on reload
    for h in list(root.handlers):
        root.removeHandler(h)

    if file_handler is not None:
        file_handler.setLevel(level)
        file_handler.setFormatter(logging.Formatter(fmt))
        root.addHandler(file_handler)

    root.addHandler(console_handler)

    logging.getLogger("uvicorn.access").setLevel(logging.WARNING)
    logging.getLogger("uvicorn.error").setLevel(logging.INFO)
    return log_path

